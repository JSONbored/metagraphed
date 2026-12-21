import { installNativeSurfaceFixtures } from "./helpers/native-surface-fixtures.ts";
installNativeSurfaceFixtures();
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { z } from "zod";
import {
  buildEconomicsArtifact,
  createLocalArtifactEnv,
} from "../scripts/lib.ts";
import { CONTRACT_VERSION } from "../src/contracts.ts";
import { buildAccountsList } from "../src/accounts-list.ts";
import { buildAccountHolderDirectory } from "../src/account-holder-directory.ts";
import {
  buildGlobalValidators,
  buildValidatorDetail,
  composeValidatorComparison,
} from "../src/metagraph-neurons.ts";
import { buildValidatorOperatorDirectory } from "../src/validator-operator-directory.ts";
import worker, { handleRequest, recordApiKeyUsage } from "../workers/api.ts";
import { EXPOSED_RESPONSE_HEADERS_VALUE } from "../workers/http.ts";
import {
  assertJsonObject as assertObject,
  mockEnv,
  parseJsonBody,
  requiredHeader,
  type Row,
} from "./row-type.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import * as meta from "../schemas-src/routes/meta-contracts.ts";
import * as chain from "../schemas-src/routes/chain-events.ts";
import * as ownership from "../schemas-src/routes/subnet-ownership-history.ts";
import * as conviction from "../schemas-src/routes/subnet-conviction.ts";
import * as subnets from "../schemas-src/routes/subnets.ts";
import * as detail from "../schemas-src/routes/subnet-detail.ts";
import * as economics from "../schemas-src/routes/economics.ts";
import * as candidateSchemas from "../schemas-src/routes/candidates-evidence.ts";
import * as endpoints from "../schemas-src/routes/endpoints-pools.ts";
import * as coverage from "../schemas-src/routes/coverage.ts";
import * as profiles from "../schemas-src/routes/subnet-profiles.ts";
import * as providers from "../schemas-src/routes/providers-rpc.ts";
import * as curation from "../schemas-src/routes/curation-gaps.ts";
import * as evidence from "../schemas-src/routes/evidence-search.ts";
import * as enrichment from "../schemas-src/routes/review-enrichment.ts";
import * as review from "../schemas-src/routes/review-gaps-profile.ts";
import * as healthSchemas from "../schemas-src/routes/health-surfaces.ts";
import { nativeOwnershipEnv } from "./helpers/native-ownership-env.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import {
  decodeWatermarkKey,
  resetDecodeWatermarkCache,
} from "../src/decode-watermark.ts";

const env = createLocalArtifactEnv() as Row;
const ProjectedSubnetsArtifactSchema = subnets.SubnetsArtifactSchema.extend({
  subnets: subnets.SubnetIndexEntrySchema.pick({
    netuid: true,
    name: true,
    slug: true,
  }).array(),
});

// `caches` is `declare const caches: CacheStorage` -- a module-scope const,
// not a `globalThis` property -- so stubbing/restoring it for a test needs
// this cast (matches workers/request-handlers/analytics.ts's own precedent).
const globalWithCaches = globalThis as unknown as { caches: Row | undefined };

function assertArray(value: unknown): asserts value is unknown[] {
  assert.ok(Array.isArray(value));
}

function endpointFixture(
  id: string,
  status: detail.EndpointResource["status"],
): detail.EndpointResource {
  return {
    id,
    surface_id: id,
    surface_key: `srf-${id}`,
    netuid: 7,
    kind: "subnet-api",
    layer: "subnet-app",
    url: `https://${id}.example.com`,
    provider: "fixture",
    operator: "fixture",
    auth_required: false,
    public_safe: true,
    publication_state: "monitored",
    monitoring_status: "monitored",
    monitoring_policy: {
      enabled: true,
      expect: "json",
      method: "GET",
      source: "fixture",
    },
    status,
    health_source: "probe-derived",
    health_stale: false,
    observed_at: null,
    last_ok: null,
    pool_eligible: false,
    score: 0,
  };
}

function r2ArchiveFixture(artifactsByKey: Row) {
  return {
    async get(key: string) {
      const artifact =
        artifactsByKey[key] || artifactsByKey[key.replace(/^latest\//, "")];
      if (!artifact) {
        return null;
      }
      return {
        async json() {
          return artifact;
        },
      };
    },
  };
}

describe("Worker runtime", () => {
  test("default export delegates to handleRequest", async () => {
    const response = await worker.fetch(
      new Request("https://metagraph.sh/api/v1/build"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const responseBody = await parseJsonBody(
      response,
      successEnvelopeSchema(meta.BuildSummaryArtifactSchema),
    );
    assert.equal(responseBody.ok, true);
  });

  test("applies a dedicated rate limiter before forwarding chain-events to DATA_API", async () => {
    let dataCalls = 0;
    let rateCalls = 0;
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events", {
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      {
        ...env,
        DATA_RATE_LIMITER: {
          limit({ key }: { key: string }) {
            rateCalls += 1;
            assert.equal(key, "data:203.0.113.9");
            return Promise.resolve({ success: false });
          },
        },
        DATA_API: {
          fetch() {
            dataCalls += 1;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(response.status, 429);
    const responseBody = await parseJsonBody(response, ErrorEnvelopeSchema);
    assert.equal(responseBody.error.code, "data_rate_limited");
    assert.equal(response.headers.get("x-ratelimit-limit"), "60");
    assert.equal(rateCalls, 1);
    assert.equal(dataCalls, 0);
  });

  test("#8386: a valid API key uses the keyed tier's limiter, keyed by accountId not IP", async () => {
    let keyedLimiterCalls = 0;
    let anonymousLimiterCalls = 0;
    let usageIncrementCalls = 0;
    const waited: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events", {
        headers: {
          "cf-connecting-ip": "203.0.113.9",
          authorization: "Bearer mg_aValidOpaqueUnkeyGeneratedSuffix",
        },
      }),
      {
        ...env,
        API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
        DATA_RATE_LIMITER: {
          limit() {
            anonymousLimiterCalls += 1;
            return Promise.resolve({ success: false });
          },
        },
        DATA_RATE_LIMITER_KEYED: {
          limit({ key }: { key: string }) {
            keyedLimiterCalls += 1;
            // #8608 made the key TIER-scoped as well, so moving an account
            // between tiers starts a fresh window on the new ceiling instead
            // of inheriting the old tier's partly-spent one. The property
            // #8386 actually guards is unchanged and still asserted here: the
            // key is derived from the ACCOUNT ID, never from the client IP.
            assert.equal(key, "data:free:99");
            assert.ok(key.endsWith(":99"), "keyed by accountId");
            assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(key), "never keyed by IP");
            return Promise.resolve({ success: true });
          },
        },
        DATA_API: {
          async fetch(request: Request) {
            const path = new URL(request.url).pathname;
            if (path === "/api/v1/internal/keys/verify") {
              return new Response(
                JSON.stringify({
                  keyId: "key_fixture",
                  managed: true,
                  valid: true,
                  tier: "free",
                  accountId: "99",
                }),
                { status: 200 },
              );
            }
            if (path === "/api/v1/internal/keys/usage") {
              usageIncrementCalls += 1;
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
              });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
      } as unknown as Env,
      ctx,
    );
    assert.equal(response.status, 200);
    assert.equal(keyedLimiterCalls, 1);
    assert.equal(anonymousLimiterCalls, 0);
    await Promise.all(waited);
    assert.equal(usageIncrementCalls, 1);
  });

  test("#8609: a KEYED request that is rate-limited records a REJECTION, not usage", async () => {
    // A 429 was never served. Counting it as usage would overstate what the
    // tenant consumed and make the dashboard disagree with the enforcement
    // layer's own counters -- the exact thing #8609's acceptance bar forbids.
    const usageBodies: Record<string, unknown>[] = [];
    const waited: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events", {
        headers: {
          "cf-connecting-ip": "203.0.113.9",
          authorization: "Bearer mg_aValidOpaqueUnkeyGeneratedSuffix",
        },
      }),
      {
        ...env,
        API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
        DATA_RATE_LIMITER: { limit: () => Promise.resolve({ success: true }) },
        DATA_RATE_LIMITER_KEYED: {
          limit: () => Promise.resolve({ success: false }),
        },
        DATA_API: {
          async fetch(request: Request) {
            const path = new URL(request.url).pathname;
            if (path === "/api/v1/internal/keys/verify") {
              return new Response(
                JSON.stringify({
                  keyId: "key_fixture",
                  managed: true,
                  valid: true,
                  tier: "free",
                  accountId: "99",
                }),
                { status: 200 },
              );
            }
            if (path === "/api/v1/internal/keys/usage") {
              const usageBody: unknown = await request.clone().json();
              assertObject(usageBody);
              usageBodies.push(usageBody);
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
      } as unknown as Env,
      ctx,
    );
    assert.equal(response.status, 429);
    await Promise.all(waited);
    const usage = usageBodies.find((b) => b.route === "chain-events");
    assert.ok(usage, "recorded against the account");
    assert.equal(usage!.rejected, true, "recorded as a REJECTION");
    assert.equal(usage!.account_id, 99);
  });

  test("#8609: an ANONYMOUS rate-limited request records nothing", async () => {
    // There is no account to attribute it to, and inventing one would put
    // keyless traffic into a per-tenant table.
    const usageCalls: unknown[] = [];
    const waited: Promise<unknown>[] = [];
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events", {
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      {
        ...env,
        API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
        DATA_RATE_LIMITER: { limit: () => Promise.resolve({ success: false }) },
        DATA_API: {
          async fetch(request: Request) {
            const path = new URL(request.url).pathname;
            if (path === "/api/v1/internal/keys/usage") usageCalls.push(1);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
      } as unknown as Env,
      { waitUntil: (p: Promise<unknown>) => waited.push(p) },
    );
    assert.equal(response.status, 429);
    await Promise.all(waited);
    assert.deepEqual(usageCalls, []);
  });

  test("recordApiKeyUsage: no-ops when the DATA_API binding is absent", () => {
    const waited: Promise<unknown>[] = [];
    recordApiKeyUsage(
      { API_KEY_LOOKUP_INTERNAL_TOKEN: "t" } as unknown as Env,
      { waitUntil: (p) => waited.push(p) },
      "42",
      "chain-events",
    );
    assert.equal(waited.length, 0);
  });

  test("recordApiKeyUsage: no-ops when API_KEY_LOOKUP_INTERNAL_TOKEN is absent", () => {
    const waited: Promise<unknown>[] = [];
    recordApiKeyUsage(
      { DATA_API: { fetch: async () => new Response("{}") } } as unknown as Env,
      { waitUntil: (p) => waited.push(p) },
      "42",
      "chain-events",
    );
    assert.equal(waited.length, 0);
  });

  test("recordApiKeyUsage: fires the internal usage call via ctx.waitUntil when both are present", async () => {
    let fetchCalls = 0;
    const waited: Promise<unknown>[] = [];
    recordApiKeyUsage(
      {
        DATA_API: {
          fetch: async (req: Request) => {
            fetchCalls += 1;
            assert.equal(
              new URL(req.url).pathname,
              "/api/v1/internal/keys/usage",
            );
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
        API_KEY_LOOKUP_INTERNAL_TOKEN: "t",
      } as unknown as Env,
      { waitUntil: (p) => waited.push(p) },
      "42",
      "chain-events",
    );
    assert.equal(waited.length, 1);
    await Promise.all(waited);
    assert.equal(fetchCalls, 1);
  });

  test("recordApiKeyUsage: fires the call directly (no waitUntil) when ctx is undefined", () => {
    let fetchCalls = 0;
    recordApiKeyUsage(
      {
        DATA_API: {
          fetch: async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
        API_KEY_LOOKUP_INTERNAL_TOKEN: "t",
      } as unknown as Env,
      undefined,
      "42",
      "chain-events",
    );
    assert.equal(fetchCalls, 1);
  });

  /**
   * The chain-events family's tier, as it actually is.
   *
   * These used to stub DATA_API, which is what let them pass while the route was
   * broken in production: the binding's Postgres store was destroyed (#9186 /
   * #9193) so the real one could only 503, and a stub that answers 200 asserts
   * the code's assumption rather than the world. #8700 removed the forward, so
   * the tier under test is R2 SQL plus the published decode watermark that gives
   * page one its ceiling.
   *
   * Returns the queries issued, so a test can assert the tier was READ and not
   * merely that some envelope came back.
   */
  function lakehouseEnv(rows: Row[], extra: Row = {}) {
    const queries: string[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      queries.push(JSON.parse(String(init.body)).query);
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: { rows } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    resetDecodeWatermarkCache();
    return {
      queries,
      env: {
        NATIVE_PROJECTIONS: "enabled",
        ...env,
        [NATIVE_FIXTURE_ENV]: "cfut_test",
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            if (key !== decodeWatermarkKey("mainnet")) return null;
            return {
              async text() {
                return JSON.stringify({ decoded_through: 8_771_082 });
              },
            };
          },
        },
        ...extra,
      } as unknown as Env,
    };
  }

  test("rewraps the tier's bare rows in the canonical envelope", async () => {
    const { env: testEnv, queries } = lakehouseEnv([
      { pallet: "System", method: "Event", count: 3 },
    ]);
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events/stats?blocks=500"),
      testEnv,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.ok(response.headers.get("etag"));
    assert.equal(queries.length, 1, "the lakehouse was never queried");
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(chain.ChainEventsStatsArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.schema_version, 1);
    assert.equal(body.data.window_blocks, 500);
    assert.equal(body.data.activity[0].pallet, "System");
    assert.equal(body.data.total_groups, 1);
    assert.equal(body.data.total_events, 3);
    assert.equal(body.data.degraded, undefined);
    assert.equal(body.meta.source, "chain-detail-hot-tier");
  });

  test("caches a chain-events GET at the edge and skips a second tier read (#6767)", async () => {
    // THE CACHE WAS DEAD IN PRODUCTION until #8700. It was written only
    // `if (upstreamOk)` on a DATA_API forward that always 503'd, so every
    // request paid a full 18.6 MB R2 SQL scan. This asserts the tier is read
    // ONCE across two identical requests, against the real tier.
    const store = new Map();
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
    try {
      const { env: testEnv, queries } = lakehouseEnv([
        { pallet: "System", method: "Event", count: 3 },
      ]);
      const waited: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
      const url = "https://metagraph.sh/api/v1/chain-events/stats?blocks=500";
      const first = await handleRequest(new Request(url), testEnv, ctx);
      assert.equal(first.status, 200);
      assert.equal(queries.length, 1);
      // The cache.put is scheduled via ctx.waitUntil, not awaited inline --
      // drain it before the second request expects a warm cache.
      await Promise.all(waited);
      assert.equal(store.size, 1);

      const second = await handleRequest(new Request(url), testEnv, ctx);
      assert.equal(second.status, 200);
      assert.equal(
        queries.length,
        1,
        "second request must not re-read the tier",
      );
      const body = await parseJsonBody(
        second,
        successEnvelopeSchema(chain.ChainEventsStatsArtifactSchema),
      );
      assert.equal(body.data.window_blocks, 500);
      // The tier label survives the cache: it travels WITH the payload, so a
      // hit cannot report a different store than the miss did.
      assert.equal(body.meta.source, "chain-detail-hot-tier");
    } finally {
      globalWithCaches.caches = undefined;
    }
  });

  // The cache key carries the network, so the two chains cannot share an entry.
  // Their block numbers overlap, so a leak would be well-formed and invisible.
  // Testnet chain history is gated while nothing ingests it
  // (src/chain-history-routes.ts), so its request must meet that gate rather
  // than the mainnet entry.
  test("a testnet request never receives the mainnet cache entry", async () => {
    const store = new Map();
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
    try {
      const { env: testEnv, queries } = lakehouseEnv([
        { pallet: "System", method: "Event", count: 3 },
      ]);
      const waited: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
      await handleRequest(
        new Request(
          "https://metagraph.sh/api/v1/chain-events/stats?blocks=500",
        ),
        testEnv,
        ctx,
      );
      await Promise.all(waited);
      assert.equal(store.size, 1);
      const testnet = await handleRequest(
        new Request(
          "https://metagraph.sh/api/v1/testnet/chain-events/stats?blocks=500",
        ),
        testEnv,
        ctx,
      );
      assert.equal(testnet.status, 404);
      assert.equal(testnet.headers.get("x-metagraph-error-code"), "not_found");
      assert.equal(store.size, 1, "the gate's answer is never cached");
      assert.equal(queries.length, 1, "testnet must not reuse mainnet's read");
    } finally {
      globalWithCaches.caches = undefined;
    }
  });

  test("never caches a failed tier read, degraded or not (#6767)", async () => {
    const store = new Map();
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
    try {
      let reads = 0;
      globalThis.fetch = (async () => {
        reads += 1;
        throw new Error("r2 sql unreachable");
      }) as unknown as typeof fetch;
      resetDecodeWatermarkCache();
      const testEnv = {
        NATIVE_PROJECTIONS: "enabled",
        ...env,
        [NATIVE_FIXTURE_ENV]: "cfut_test",
      } as unknown as Env;
      const waited: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
      const response = await handleRequest(
        new Request("https://metagraph.sh/api/v1/chain-events/stats?blocks=1"),
        testEnv,
        ctx,
      );
      // #9146: a failed tier degrades to the schema-stable empty rather than
      // erroring. The CACHE invariant is the load-bearing half here -- a
      // degraded empty must never be cached, or one blip pins zeros in for the
      // whole TTL.
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("x-metagraph-degraded"),
        "tier_unavailable",
      );
      const body = await parseJsonBody(
        response,
        successEnvelopeSchema(chain.ChainEventsStatsArtifactSchema),
      );
      assert.deepEqual(body.data.degraded, { reason: "tier_unavailable" });
      assert.equal(body.data.total_groups, undefined);
      assert.equal(body.data.total_events, undefined);
      await Promise.all(waited);
      assert.equal(
        store.size,
        0,
        "neither an error NOR a degraded empty may be cached",
      );
      assert.ok(reads > 0, "the tier must have been attempted");
    } finally {
      globalWithCaches.caches = undefined;
    }
  });

  test("routes /api/v1/subnets/:netuid/ownership-history through the same tier (#6637)", async () => {
    const native = nativeOwnershipEnv();
    const testEnv = mockEnv({ ...env, ...native.env });
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets/7/ownership-history"),
      testEnv,
      {},
    );
    assert.equal(response.status, 200);
    assert.ok(native.keys.some((key) => key.endsWith("/chain-ownership.json")));
    assert.ok(
      native.keys.includes(
        "metagraph/state-archive/v1/subnet_ownership_history/current.json",
      ),
    );
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(ownership.SubnetOwnershipHistoryArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.netuid, 7);
    assert.deepEqual(body.data.ownership_changes, []);
    assert.equal(body.meta.source, "lakehouse-cold-tier");
  });

  test("routes /api/v1/subnets/:netuid/conviction through the LIVE chain tier (#6638)", async () => {
    // The one member of the family that is not a lakehouse read: it queries
    // chain storage at request time (#9319), and `meta.source` has to say so.
    const calls: string[] = [];
    globalThis.fetch = (async (_u: unknown, init: unknown) => {
      const body = JSON.parse(
        String((init as { body?: string })?.body ?? "{}"),
      );
      calls.push(String(body.method));
      const result =
        body.method === "chain_getHeader"
          ? { number: "0x85d1db" }
          : body.method === "chain_getFinalizedHead"
            ? `0x${"ab".repeat(32)}`
            : body.method === "state_getKeysPaged"
              ? []
              : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    }) as unknown as typeof fetch;
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets/1/conviction"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.ok(calls.length > 0, "the chain was never read");
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(conviction.SubnetConvictionArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.netuid, 1);
    assert.deepEqual(body.data.leaderboard, []);
    assert.equal(body.meta.source, "live-chain-storage");
  });

  const CHAIN_EVENTS_CSV_HEADER =
    "block_number,event_index,pallet,method,phase,extrinsic_index,observed_at";

  test("serializes the chain-events feed to CSV on ?format=csv", async () => {
    const { env: testEnv, queries } = lakehouseEnv([
      {
        block_number: 8454388,
        event_index: 3,
        pallet: "Balances",
        method: "Transfer",
        args: '{"from":"5A","to":"5B"}',
        phase: "ApplyExtrinsic",
        extrinsic_index: 2,
        observed_at: 1751500800000,
      },
    ]);
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events?format=csv"),
      testEnv,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(queries.length, 1, "the lakehouse was never queried");
    assert.match(requiredHeader(response, "content-type"), /text\/csv/);
    assert.match(
      requiredHeader(response, "content-disposition"),
      /attachment; filename="/,
    );
    const lines = (await response.text()).trim().split("\r\n");
    assert.equal(lines[0], CHAIN_EVENTS_CSV_HEADER);
    assert.equal(lines.length, 2);
    const cells = lines[1].split(",");
    assert.equal(cells[0], "8454388"); // block_number
    assert.equal(cells[2], "Balances"); // pallet
    assert.equal(cells[3], "Transfer"); // method
    // The nested `args` value is intentionally not a CSV column.
    assert.equal(cells.length, CHAIN_EVENTS_CSV_HEADER.split(",").length);
  });

  test("emits a header-only chain-events CSV when the feed is empty", async () => {
    const { env: testEnv } = lakehouseEnv([]);
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/chain-events?pallet=Balances&format=csv",
      ),
      testEnv,
      {},
    );
    assert.equal(response.status, 200);
    assert.match(requiredHeader(response, "content-type"), /text\/csv/);
    assert.equal((await response.text()).trim(), CHAIN_EVENTS_CSV_HEADER);
  });

  test("emits a header-only chain-events CSV when the cached payload has no events", async () => {
    // Defensive path for the `Array.isArray(...) ? … : []` guard. It is
    // reachable through the CACHE: an entry written by an earlier deploy in a
    // different payload shape outlives that deploy by its whole TTL, and a CSV
    // export must yield a header-only file rather than throw on it.
    globalWithCaches.caches = {
      default: {
        async match() {
          return new Response(
            JSON.stringify({
              data: { count: 0 },
              source: "lakehouse-cold-tier",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        async put() {},
      },
    };
    try {
      const response = await handleRequest(
        new Request("https://metagraph.sh/api/v1/chain-events?format=csv"),
        {
          NATIVE_PROJECTIONS: "enabled",
          ...env,
          [NATIVE_FIXTURE_ENV]: "cfut_test",
        } as unknown as Env,
        {},
      );
      assert.equal(response.status, 200);
      assert.match(requiredHeader(response, "content-type"), /text\/csv/);
      assert.equal((await response.text()).trim(), CHAIN_EVENTS_CSV_HEADER);
    } finally {
      globalWithCaches.caches = undefined;
    }
  });

  test("chain-events rejects a typo'd filter instead of serving unfiltered data", async () => {
    // #9149. This proxy forwards path+search verbatim and DATA_API ignores what
    // it does not recognise, so `?palet=Balances` used to return the UNFILTERED
    // feed as a 200 -- and it never reached DATA_API's notice at all.
    //
    // The DATA_API binding below throws: if validation is removed, this test
    // fails by surfacing that throw rather than by a quiet assertion, because a
    // rejected request must never reach the upstream (nor mint a cache entry
    // keyed on the typo).
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/chain-events?pallet=Balances&methd=Transfer",
      ),
      {
        ...env,
        DATA_API: {
          fetch() {
            throw new Error("upstream must not be called for a rejected query");
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(response.status, 400);
    const body = await parseJsonBody(response, ErrorEnvelopeSchema);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "methd");
  });

  // The other kind of caller error: a DECLARED parameter whose VALUE the tier
  // cannot express. The reader returns null for that and for an unreachable
  // door alike, so degrading here would hide a typo'd filter behind an empty
  // feed that looks measured -- and the tier must not be read at all.
  test("chain-events rejects an unusable filter VALUE, not just an unknown name", async () => {
    const { env: testEnv, queries } = lakehouseEnv([]);
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/chain-events?pallet=Balances%3B%20DROP",
      ),
      testEnv,
      {},
    );
    assert.equal(response.status, 400);
    const body = await parseJsonBody(response, ErrorEnvelopeSchema);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "pallet");
    assert.equal(queries.length, 0, "an unusable filter must not be queried");
  });

  test("chain-events still serves a request whose params are all declared", async () => {
    // The other direction: a validator that rejected real parameters would
    // break the route more visibly than the bug it replaced.
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/chain-events?pallet=Balances&method=Transfer&limit=5",
      ),
      {
        ...env,
        DATA_API: {
          fetch() {
            return new Response(JSON.stringify({ events: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const responseBody = await parseJsonBody(
      response,
      successEnvelopeSchema(chain.ChainEventsFeedArtifactSchema),
    );
    assert.equal(responseBody.ok, true);
  });

  test("chain-events/stats ignores ?format=csv and keeps the JSON envelope", async () => {
    // Only the feed exposes a top-level row array; the stats aggregate has none,
    // so a CSV request must fall through to the enveloped JSON, not a bogus export.
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/chain-events/stats?blocks=500&format=csv",
      ),
      {
        ...env,
        DATA_API: {
          fetch() {
            return new Response(
              JSON.stringify({ window_blocks: 500, groups: 0, activity: [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.match(requiredHeader(response, "content-type"), /application\/json/);
    const responseBody = await parseJsonBody(
      response,
      successEnvelopeSchema(chain.ChainEventsStatsArtifactSchema),
    );
    assert.equal(responseBody.ok, true);
  });

  test("a HEAD chain-events probe gets the bodiless 200, not a 405", async () => {
    // This used to need a workaround: DATA_API was GET-only, so the proxy had
    // to forward a GET on HEAD's behalf or the probe got the data Worker's 405
    // instead of the bodiless 200 every other GET route gives. With the
    // forward gone the tier is read directly and envelopeResponse strips the
    // body -- the guarantee is the same, the workaround is not needed.
    const { env: testEnv, queries } = lakehouseEnv([
      { pallet: "System", method: "Event", count: 3 },
    ]);
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events/stats", {
        method: "HEAD",
      }),
      testEnv,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
    assert.ok(response.headers.get("etag"));
    assert.equal(queries.length, 1, "the tier must still be read for HEAD");
  });

  test("degrades a DATA_API upstream 5xx instead of erroring", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events"),
      {
        ...env,
        DATA_API: {
          fetch() {
            return new Response(
              JSON.stringify({ error: "data query failed" }),
              {
                status: 502,
                headers: { "content-type": "application/json" },
              },
            );
          },
        },
      } as unknown as Env,
      {},
    );
    // #9146: a 5xx from the tier degrades. A 4xx still surfaces as an error
    // envelope -- covered in tests/chain-events-degraded.test.ts.
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("x-metagraph-degraded"),
      "tier_unavailable",
    );
    const degraded = await parseJsonBody(
      response,
      successEnvelopeSchema(chain.ChainEventsFeedArtifactSchema),
    );
    assert.equal(degraded.ok, true);
    assert.deepEqual(degraded.data.events, []);
    assert.deepEqual(degraded.data.degraded, { reason: "tier_unavailable" });
  });

  test("degrades when the DATA_API binding is absent", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/chain-events"),
      env as unknown as Env,
      {},
    );
    // #9146: an absent binding degrades for these READ routes too. The
    // user-state write proxies (alerts/auth/keys) keep their 503 -- see
    // tests/data-api-unreachable.test.ts.
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("x-metagraph-degraded"),
      "tier_unavailable",
    );
  });

  test("serves API envelopes with cache and CORS headers", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets/7"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-metagraph-cache-profile"), "standard");
    assert.ok(response.headers.get("etag"));
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(detail.SubnetDetailArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.subnet.netuid, 7);
    // published_at is null when no control KV pointer is bound.
    assert.equal(body.meta.published_at, null);
  });

  test("surfaces meta.published_at from the KV latest pointer", async () => {
    const publishedAt = "2026-06-09T13:57:16.231Z";
    const controlEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string, options?: { type?: string }) {
          assert.equal(key, "metagraph:latest");
          assert.equal(options?.type, "json");
          return { latest_prefix: "latest/", published_at: publishedAt };
        },
      },
    };
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets/7"),
      controlEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(detail.SubnetDetailArtifactSchema),
    );
    assert.equal(body.meta.published_at, publishedAt);
    // generated_at is now served LIVE as the real publish time (serve-time overlay);
    // the baked epoch marker (issue #349) is never exposed to consumers.
    assert.equal(body.meta.generated_at, publishedAt);
  });

  test("/api/v1/build serves published_at + generated_at from the KV pointer (live, not the baked marker)", async () => {
    const publishedAt = "2026-06-12T21:06:24.956Z";
    const controlEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string, options?: { type?: string }) {
          assert.equal(key, "metagraph:latest");
          assert.equal(options?.type, "json");
          return { latest_prefix: "latest/", published_at: publishedAt };
        },
      },
    };
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/build"),
      controlEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(meta.BuildSummaryArtifactSchema),
    );
    // The committed build-summary body carries published_at:null; serve overlays
    // the real publish pointer so a body-reading agent sees genuine freshness.
    assert.equal(body.data.published_at, publishedAt);
    assert.equal(body.meta.published_at, publishedAt);
    // generated_at is served LIVE as the real publish time (serve-time overlay), so
    // a body-reading agent sees the true date, not the baked epoch marker (#349).
    assert.equal(body.data.generated_at, publishedAt);
  });

  test("/api/v1/economics serves the live KV blob (meta.source: live-kv)", async () => {
    const archive = await env.METAGRAPH_ARCHIVE.get("latest/economics.json");
    assert.ok(archive);
    const baseline = economics.EconomicsArtifactSchema.parse(
      await archive.json(),
    );
    const subnet = baseline.subnets.find((row) => row.netuid === 7);
    assert.ok(subnet, "the generated economics fixture includes subnet 7");
    const liveBlob = buildEconomicsArtifact({
      subnets: [{ netuid: 7, slug: "x", name: "X" }],
      economicsByNetuid: new Map([[7, { ...subnet, alpha_price_tao: 1 }]]),
      generatedAt: "1970-01-01T00:00:00.000Z",
      capturedAt: new Date(Date.now() - 60_000).toISOString(), // fresh
      network: "finney",
    });
    const liveEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string, options?: { type?: string }) {
          if (key === "economics:current") {
            assert.equal(options?.type, "json");
            return liveBlob;
          }
          return null;
        },
      },
    };
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/economics"),
      liveEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(economics.EconomicsArtifactSchema),
    );
    assert.equal(body.meta.source, "live-kv");
    assert.equal(body.data.subnets[0].netuid, 7);
    assert.equal(body.data.summary.with_economics_count, 1);
  });

  test("/api/v1/economics falls back to the R2 artifact when KV is cold (meta.source: r2-fallback)", async () => {
    // Base env has no METAGRAPH_CONTROL → resolveLiveEconomics returns null →
    // the committed R2 economics.json serves, exactly as before this tier existed.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/economics"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(economics.EconomicsArtifactSchema),
    );
    assert.equal(body.meta.source, "r2-fallback");
    assert.ok(Array.isArray(body.data.subnets));
  });

  test("/api/v1/economics rejects a stale KV blob and falls back to R2", async () => {
    const staleEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string) {
          if (key === "economics:current") {
            return {
              schema_version: 1,
              contract_version: CONTRACT_VERSION,
              captured_at: "2020-01-01T00:00:00.000Z", // way past the 8h window
              summary: { with_economics_count: 1 },
              subnets: [{ netuid: 7, emission_share: 1 }],
            };
          }
          return null;
        },
      },
    };
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/economics"),
      staleEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(economics.EconomicsArtifactSchema),
    );
    assert.equal(body.meta.source, "r2-fallback");
  });

  test("/.well-known/mcp/server-card.json overlays published_at from the KV pointer", async () => {
    const publishedAt = "2026-06-12T21:06:24.956Z";
    const controlEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string, options?: { type?: string }) {
          assert.equal(key, "metagraph:latest");
          assert.equal(options?.type, "json");
          return { latest_prefix: "latest/", published_at: publishedAt };
        },
      },
    };
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/.well-known/mcp/server-card.json"),
      controlEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.ok(response.headers.get("etag"));
    const card: unknown = await response.json();
    assertObject(card);
    // The committed card carries published_at:null; serve overlays the real
    // publish pointer. generated_at (the build marker, epoch-0 in CI / real in a
    // production refresh) must not be clobbered by the overlay; content_hash +
    // serverInfo are preserved.
    assert.equal(card.published_at, publishedAt);
    assert.notEqual(card.generated_at, publishedAt);
    assert.ok(card.content_hash, "card must keep its content_hash");
    assertObject(card.serverInfo);
    assert.ok(card.serverInfo.name, "card must keep serverInfo");

    // Cold (no KV pointer): published_at stays null, card still serves.
    const cold = await handleRequest(
      new Request("https://api.metagraph.sh/.well-known/mcp/server-card.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(cold.status, 200);
    const coldCard: unknown = await cold.json();
    assertObject(coldCard);
    assert.equal(coldCard.published_at, null);
  });

  test("serves a health readiness probe", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/health"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assertObject(body);
    assertObject(body.bindings);
    assert.equal(body.status, "ok");
    assert.equal(body.service, "metagraphed");
    assert.equal(body.bindings.assets, true);
    assert.equal(typeof body.bindings.archive, "boolean");
    assert.equal(typeof body.bindings.r2, "boolean");
    assert.equal(typeof body.bindings.kv, "boolean");

    const head = await handleRequest(
      new Request("https://metagraph.sh/health", { method: "HEAD" }),
      env as unknown as Env,
      {},
    );
    assert.equal(head.status, 200);

    const post = await handleRequest(
      new Request("https://metagraph.sh/health", { method: "POST" }),
      env as unknown as Env,
      {},
    );
    assert.equal(post.status, 405);
  });

  test("native archive readiness does not claim an R2 dependency", async () => {
    for (const mode of ["native", "native-read-legacy", "r2"]) {
      const response = await handleRequest(
        new Request("https://metagraph.sh/health"),
        {
          ...env,
          ARCHIVE_OBJECT_STORAGE: mode,
          ARCHIVE_CATALOG_STORE: {
            read: async () => [],
            insert: async () => [],
            replace: async () => [],
          },
        } as unknown as Env,
        {},
      );
      assert.equal(response.status, 200);
      const body: unknown = await response.json();
      assertObject(body);
      assertObject(body.bindings);
      assert.equal(body.bindings.archive, true);
      assert.equal(body.bindings.r2, mode !== "native");
    }
  });

  test("returns 504 when an R2 read exceeds the timeout", async () => {
    const slowEnv = {
      ...env,
      METAGRAPH_R2_TIMEOUT_MS: "20",
      METAGRAPH_ARCHIVE: {
        async get() {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return {
            async json() {
              return {};
            },
          };
        },
      },
    };
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets/7.json"),
      slowEnv as unknown as Env,
      {},
    );
    assert.equal(response.status, 504);
    const responseBody = await parseJsonBody(response, ErrorEnvelopeSchema);
    assert.equal(responseBody.error.code, "r2_timeout");
  });

  test("renders a self-hosted SVG health badge for a subnet", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/health/badges/7.svg"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "image/svg+xml; charset=utf-8",
    );
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const etag = requiredHeader(response, "etag");
    assert.ok(etag);
    const svg = await response.text();
    assert.match(svg, /^<svg/);
    assert.match(svg, /SN7/);

    const cached = await handleRequest(
      new Request("https://metagraph.sh/metagraph/health/badges/7.svg", {
        headers: { "if-none-match": etag },
      }),
      env as unknown as Env,
      {},
    );
    assert.equal(cached.status, 304);
  });

  test("renders a graceful badge for a subnet without a badge artifact", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/health/badges/99999.svg"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "image/svg+xml; charset=utf-8",
    );
    const svg = await response.text();
    assert.match(svg, /SN99999/);
    assert.match(svg, /unavailable/);
  });

  test("serves raw R2-tier artifacts from archive storage", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets/7.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-metagraph-artifact-source"), "r2");
    assert.equal(response.headers.get("x-metagraph-storage-tier"), "r2");
    const responseBody = await parseJsonBody(
      response,
      detail.SubnetDetailArtifactSchema,
    );
    assert.equal(responseBody.subnet.netuid, 7);

    const candidates = await handleRequest(
      new Request("https://metagraph.sh/metagraph/candidates.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(candidates.status, 200);
    assert.equal(candidates.headers.get("x-metagraph-artifact-source"), "r2");
    assert.equal(candidates.headers.get("x-metagraph-storage-tier"), "r2");
    const candidatesBody = await parseJsonBody(
      candidates,
      candidateSchemas.CandidatesArtifactSchema,
    );
    assert.equal(Array.isArray(candidatesBody.candidates), true);

    const reviewQueue = await handleRequest(
      new Request("https://metagraph.sh/metagraph/review-queue.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(reviewQueue.status, 200);
    assert.equal(reviewQueue.headers.get("x-metagraph-artifact-source"), "r2");
    assert.equal(reviewQueue.headers.get("x-metagraph-storage-tier"), "r2");
    const reviewQueueBody = await parseJsonBody(
      reviewQueue,
      candidateSchemas.CandidatesArtifactSchema,
    );
    assert.equal(Array.isArray(reviewQueueBody.candidates), true);

    const missingArchive = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets/7.json"),
      {
        ASSETS: env.ASSETS,
      } as unknown as Env,
      {},
    );
    assert.equal(missingArchive.status, 404);
    const missingArchiveBody = await parseJsonBody(
      missingArchive,
      ErrorEnvelopeSchema,
    );
    assert.equal(missingArchiveBody.error.code, "r2_binding_missing");

    const assetMissing = await env.ASSETS.fetch(
      new Request("https://assets.local/metagraph/nope.json"),
    );
    assert.equal(assetMissing.status, 404);
  });

  test("allows explicit static fallback for R2-only artifacts in local mode", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/endpoints.json"),
      {
        ASSETS: {
          async fetch() {
            return Response.json({
              schema_version: 1,
              generated_at: "1970-01-01T00:00:00.000Z",
              source: "fixture",
              summary: {
                endpoint_count: 1,
                monitored_count: 1,
                pool_eligible_count: 0,
              },
              endpoints: [endpointFixture("local-fallback", "unknown")],
            });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get() {
            return null;
          },
        },
        METAGRAPH_ALLOW_R2_STATIC_FALLBACK: "true",
      } as unknown as Env,
      {},
    );

    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("x-metagraph-artifact-source"),
      "static-assets",
    );
    assert.equal(response.headers.get("x-metagraph-storage-tier"), "r2");
    const responseBody = await parseJsonBody(
      response,
      endpoints.EndpointsArtifactSchema,
    );
    assert.equal(responseBody.endpoints[0].id, "local-fallback");
  });

  test("serves coverage/subnets from R2 (R2-only, no committed copy)", async () => {
    const archive = await env.METAGRAPH_ARCHIVE.get("latest/coverage.json");
    assert.ok(archive);
    const fresh = {
      ...coverage.CoverageArtifactSchema.parse(await archive.json()),
      native_snapshot_captured_at: "2026-06-14T14:06:28.000Z",
    };

    // subnets/coverage are R2-only (#1003): R2 warm → the published copy serves.
    const warm = await handleRequest(
      new Request("https://metagraph.sh/metagraph/coverage.json"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            assert.equal(key, "latest/coverage.json");
            return {
              async json() {
                return fresh;
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(warm.status, 200);
    assert.equal(warm.headers.get("x-metagraph-artifact-source"), "r2");
    const warmBody = await parseJsonBody(warm, coverage.CoverageArtifactSchema);
    assert.equal(
      warmBody.native_snapshot_captured_at,
      "2026-06-14T14:06:28.000Z",
    );

    // R2 cold → 404. There is no committed copy to fall back to anymore, and the
    // static-asset fallback is opt-in (METAGRAPH_ALLOW_R2_STATIC_FALLBACK),
    // covered by the local-mode test above.
    const cold = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets.json"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get() {
            return null;
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(cold.status, 404);
  });

  test("stored account rankings cannot bypass principal guards", async () => {
    const rows = [
      {
        hotkey: "hk-a",
        coldkey: "ck-a",
        netuid: 3,
        uid: 7,
        validator_permit: 1,
        stake_tao: 999,
        emission_tao: 4,
        captured_at: Date.parse("2026-10-17T00:00:00.000Z"),
        block_number: 9_000_000,
      },
    ];
    const priceByNetuid = new Map([[3, 0.5]]);
    const list = buildAccountsList(rows, { priceByNetuid });
    const directory = buildAccountHolderDirectory(rows, { priceByNetuid });
    for (const { path, current, legacy } of [
      {
        path: "/metagraph/accounts.json",
        current: list,
        legacy: (value: number) => ({
          ...list,
          accounts: [{ ...list.accounts[0], total_stake_tao: value }],
        }),
      },
      {
        path: "/metagraph/accounts/directory.json",
        current: directory,
        legacy: (value: number) => ({
          ...directory,
          priced_registered_stake_tao: value,
        }),
      },
    ]) {
      for (const network of ["", "finney/"]) {
        const request = new Request(
          `https://metagraph.sh${path.replace("/metagraph/", `/metagraph/${network}`)}`,
        );
        for (const value of [0, 123]) {
          const response = await handleRequest(
            request,
            {
              METAGRAPH_ARCHIVE: r2ArchiveFixture({
                [path.slice("/metagraph/".length)]: legacy(value),
              }),
            } as unknown as Env,
            {},
          );
          assert.equal(response.status, 503);
          const body = await parseJsonBody(response, ErrorEnvelopeSchema);
          assert.equal(body.error.code, "artifact_principal_unavailable");
          assert.equal(body.meta.artifact_path, path);
          assert.equal(Object.hasOwn(body, "accounts"), false);
          assert.equal(Object.hasOwn(body, "rankings"), false);
        }
        const accepted = await handleRequest(
          request,
          {
            METAGRAPH_ARCHIVE: r2ArchiveFixture({
              [path.slice("/metagraph/".length)]: current,
            }),
          } as unknown as Env,
          {},
        );
        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), current);
      }
    }
  });

  test("raw validator selections decline old capital while complete comparisons retain their evidence", async () => {
    const capturedAt = Date.parse("2026-10-17T00:00:00.000Z");
    const rows = [
      {
        hotkey: "hk-a",
        coldkey: "ck-a",
        netuid: 7,
        uid: 2,
        validator_permit: 1,
        stake_tao: 300,
        emission_tao: 4,
        validator_trust: 0.8,
        take: 0.1,
        captured_at: capturedAt,
        block_number: 9_000_000,
      },
    ];
    const options = { priceByNetuid: new Map([[7, 0.5]]) };
    const global = buildGlobalValidators(rows, options);
    const operators = buildValidatorOperatorDirectory(global);
    for (const { path, current, legacy } of [
      {
        path: "/metagraph/validators.json",
        current: global,
        legacy: (value: number) => ({
          ...global,
          validators: (global.validators as Row[]).map((row) => ({
            ...row,
            total_stake_tao: value,
          })),
        }),
      },
      {
        path: "/metagraph/validators/operators.json",
        current: operators,
        legacy: (value: number) => ({
          ...operators,
          operators: operators.operators.map((row) => ({
            ...row,
            apy_estimate: value,
          })),
        }),
      },
    ]) {
      for (const network of ["", "finney/"]) {
        const request = new Request(
          `https://metagraph.sh${path.replace("/metagraph/", `/metagraph/${network}`)}`,
        );
        for (const value of [0, 123]) {
          const response = await handleRequest(
            request,
            {
              METAGRAPH_ARCHIVE: r2ArchiveFixture({
                [path.slice("/metagraph/".length)]: legacy(value),
              }),
            } as unknown as Env,
            {},
          );
          assert.equal(response.status, 503);
          assert.equal(
            (await parseJsonBody(response, ErrorEnvelopeSchema)).error.code,
            "artifact_principal_unavailable",
          );
        }
        const accepted = await handleRequest(
          request,
          {
            METAGRAPH_ARCHIVE: r2ArchiveFixture({
              [path.slice("/metagraph/".length)]: current,
            }),
          } as unknown as Env,
          {},
        );
        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), current);
      }
    }

    const detail = buildValidatorDetail(rows, "hk-a", options);
    const comparison = composeValidatorComparison(
      [{ ...detail, hotkey: "hk-b" }, detail],
      { netuid: 7 },
    );
    for (const value of [0, 123]) {
      const response = await handleRequest(
        new Request("https://metagraph.sh/metagraph/compare/validators.json"),
        {
          METAGRAPH_ARCHIVE: r2ArchiveFixture({
            "compare/validators.json": {
              ...comparison,
              validators: (comparison.validators as Row[]).map((validator) => ({
                ...validator,
                total_stake_tao: value,
                apy_estimate: value,
                apy_estimate_eligible_subnet_count: 9,
              })),
            },
          }),
        } as unknown as Env,
        {},
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), comparison);
    }
  });

  test("raw provenance guards preserve unrelated JSON and decline malformed account selections", async () => {
    for (const data of [null, 7, "evidence", [1, 2]]) {
      const response = await handleRequest(
        new Request("https://metagraph.sh/metagraph/coverage.json"),
        {
          METAGRAPH_ARCHIVE: {
            get: async () => ({ json: async () => data }),
          },
        } as unknown as Env,
        {},
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), data);
    }
    for (const data of [null, 7, [], { accounts: null }]) {
      const response = await handleRequest(
        new Request("https://metagraph.sh/metagraph/accounts.json"),
        {
          METAGRAPH_ARCHIVE: {
            get: async () => ({ json: async () => data }),
          },
        } as unknown as Env,
        {},
      );
      assert.equal(response.status, 503);
      assert.equal(
        (await parseJsonBody(response, ErrorEnvelopeSchema)).error.code,
        "artifact_principal_unavailable",
      );
    }
  });

  test("raw comparison declines malformed containers and envelopes carrying legacy capital", async () => {
    const capital = { total_stake_tao: 123, apy_estimate: 0.5 };
    for (const data of [
      { validators: capital },
      { validators: [null, capital] },
      { validators: [[capital]] },
      { data: [capital] },
      { data: { validators: capital } },
      [capital],
    ]) {
      for (const network of ["", "finney/"]) {
        const response = await handleRequest(
          new Request(
            `https://metagraph.sh/metagraph/${network}compare/validators.json`,
          ),
          {
            METAGRAPH_ARCHIVE: {
              get: async () => ({ json: async () => data }),
            },
          } as unknown as Env,
          {},
        );
        assert.equal(response.status, 503);
        const body = await parseJsonBody(response, ErrorEnvelopeSchema);
        assert.equal(body.error.code, "artifact_principal_unavailable");
        assert.equal(Object.hasOwn(body, "validators"), false);
      }
    }
  });

  test("generic principal-sensitive route variants cannot revive stored or cached capital", async () => {
    const previousCaches = globalWithCaches.caches;
    let cacheReads = 0;
    let storedReads = 0;
    const legacy = { total_stake_tao: 123, stake_dominance: 0.5 };
    globalWithCaches.caches = {
      default: {
        async match() {
          cacheReads += 1;
          return Response.json({ data: legacy });
        },
        async put() {
          throw new Error("unavailable account variants must not be cached");
        },
      },
    } as unknown as Row;
    try {
      for (const prefix of ["", "mainnet/", "testnet/"]) {
        for (const route of [
          "accounts/",
          "accounts/directory/",
          "accounts/5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F/portfolio/",
          "validators/",
          "validators/operators/",
          "validators/5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F/",
          "validators/5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F/history/?window=7d&netuid=7",
          "compare/validators/?hotkeys=5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F,5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5&netuid=7",
        ]) {
          const response = await handleRequest(
            new Request(`https://metagraph.sh/api/v1/${prefix}${route}`),
            {
              METAGRAPH_ARCHIVE: {
                async get() {
                  storedReads += 1;
                  return { json: async () => legacy };
                },
              },
            } as unknown as Env,
            {},
          );
          assert.equal(response.status, 404);
          assert.equal(
            (await parseJsonBody(response, ErrorEnvelopeSchema)).error.code,
            "artifact_computed_live",
          );
        }
      }
      assert.equal(
        cacheReads,
        0,
        "legacy static cache bodies are not consulted",
      );
      assert.equal(storedReads, 0, "a live-only route has no stored fallback");
    } finally {
      globalWithCaches.caches = previousCaches;
    }
  });

  test("serves metagraph latest as an R2-backed raw artifact", async () => {
    const r2KeysRequested: string[] = [];
    const metagraphLatest = {
      schema_version: 1,
      generated_at: "1970-01-01T00:00:00.000Z",
      network: "finney",
      source: { kind: "fixture" },
      subnets: [],
    };
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/metagraph/latest.json"),
      {
        ASSETS: env.ASSETS,
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            r2KeysRequested.push(key);
            assert.equal(key, "latest/metagraph/latest.json");
            return {
              async json() {
                return metagraphLatest;
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-metagraph-artifact-source"), "r2");
    assert.equal(response.headers.get("x-metagraph-storage-tier"), "r2");
    assert.deepEqual(r2KeysRequested, ["latest/metagraph/latest.json"]);
    const responseBody = await parseJsonBody(
      response,
      subnets.SubnetsArtifactSchema,
    );
    assert.equal(responseBody.network, "finney");
  });

  test("serves raw R2-backed schema snapshot artifacts", async () => {
    const r2KeysRequested: string[] = [];
    const schemaSnapshot = {
      schema_version: 1,
      contract_version: CONTRACT_VERSION,
      generated_at: "1970-01-01T00:00:00.000Z",
      observed_at: "2999-01-01T00:00:00.000Z",
      surface_id: "example-openapi",
      schema_url: "https://example.com/openapi.json",
      hash: "abc123",
      openapi_version: "3.1.0",
      title: "Example API",
    };
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/metagraph/schemas/example-openapi.json",
      ),
      {
        ASSETS: env.ASSETS,
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            r2KeysRequested.push(key);
            if (key === "latest/schemas/index.json") {
              return {
                async json() {
                  return {
                    schemas: [
                      {
                        status: "captured",
                        path: "/metagraph/schemas/example-openapi.json",
                        surface_id: schemaSnapshot.surface_id,
                        hash: schemaSnapshot.hash,
                      },
                    ],
                  };
                },
              };
            }
            assert.equal(key, "latest/schemas/example-openapi.json");
            return {
              async json() {
                return schemaSnapshot;
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-metagraph-artifact-source"), "r2");
    assert.equal(response.headers.get("x-metagraph-storage-tier"), "r2");
    assert.deepEqual(r2KeysRequested, [
      "latest/schemas/example-openapi.json",
      "latest/schemas/index.json",
    ]);
    const responseBody = await parseJsonBody(
      response,
      profiles.SchemaSnapshotSchema,
    );
    assert.equal(responseBody.title, "Example API");
  });

  test("rejects raw artifact paths outside public contracts before storage lookup", async () => {
    const assetRequests: string[] = [];
    const r2KeysRequested: string[] = [];
    const response = await handleRequest(
      new Request("https://metagraph.sh/metagraph/internal/control.json"),
      {
        ASSETS: {
          async fetch(request: Request) {
            assetRequests.push(new URL(request.url).pathname);
            return Response.json({ secret_token: "should-not-be-public" });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            r2KeysRequested.push(key);
            return {
              async json() {
                return { secret_token: "should-not-be-public" };
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );

    assert.equal(response.status, 404);
    assert.equal(response.headers.get("x-metagraph-error-code"), "not_found");
    assert.deepEqual(assetRequests, []);
    assert.deepEqual(r2KeysRequested, []);
    const responseBody = await parseJsonBody(response, ErrorEnvelopeSchema);
    assert.equal(
      responseBody.meta.artifact_path,
      "/metagraph/internal/control.json",
    );
  });

  test("supports HEAD, ETag revalidation, and CORS preflight", async () => {
    const head = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets", { method: "HEAD" }),
      env as unknown as Env,
      {},
    );
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.ok(head.headers.get("etag"));

    const source = await handleRequest(
      new Request("https://metagraph.sh/api/v1/contracts"),
      env as unknown as Env,
      {},
    );
    const cached = await handleRequest(
      new Request("https://metagraph.sh/api/v1/contracts", {
        headers: { "if-none-match": requiredHeader(source, "etag") },
      }),
      env as unknown as Env,
      {},
    );
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), "");

    // The raw artifact path revalidates too (a separate call site from the
    // envelope path); `*` matches any current representation.
    const raw = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets/7.json"),
      env as unknown as Env,
      {},
    );
    const rawConditional = await handleRequest(
      new Request("https://metagraph.sh/metagraph/subnets/7.json", {
        headers: { "if-none-match": "*" },
      }),
      env as unknown as Env,
      {},
    );
    assert.ok(raw.headers.get("etag"));
    assert.equal(rawConditional.status, 304);

    const options = await handleRequest(
      new Request("https://metagraph.sh/api/v1/contracts", {
        method: "OPTIONS",
      }),
      env as unknown as Env,
      {},
    );
    assert.equal(options.status, 204);
    assert.equal(
      options.headers.get("access-control-allow-methods"),
      "GET, HEAD, OPTIONS",
    );

    const rpcOptions = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", { method: "OPTIONS" }),
      env as unknown as Env,
      {},
    );
    assert.equal(rpcOptions.status, 204);
    assert.equal(
      rpcOptions.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("validates list query parameters with route-specific contracts", async () => {
    const invalidCases = [
      ["/api/v1/subnets?limit=0", "limit"],
      ["/api/v1/subnets?limit=1001", "limit"],
      ["/api/v1/subnets?cursor=nope", "cursor"],
      ["/api/v1/subnets?order=sideways", "order"],
      ["/api/v1/subnets?sort=nope", "sort"],
      ["/api/v1/subnets?fields=netuid,nope", "fields"],
      ["/api/v1/subnets?netuid=nope", "netuid"],
      ["/api/v1/subnets?subnet_type=nope", "subnet_type"],
      ["/api/v1/subnets/7/endpoints?netuid=7", "netuid"],
      ["/api/v1/subnets?statuss=active", "statuss"],
    ];

    for (const [path, parameter] of invalidCases) {
      const response = await handleRequest(
        new Request(`https://metagraph.sh${path}`),
        env as unknown as Env,
        {},
      );
      assert.equal(response.status, 400);
      const body = await parseJsonBody(response, ErrorEnvelopeSchema);
      assert.equal(body.error.code, "invalid_query");
      assert.equal(body.meta.parameter, parameter);
    }

    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/subnets?q=allways&sort=netuid&order=desc&limit=1&cursor=0",
      ),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(subnets.SubnetsArtifactSchema),
    );
    assert.ok(body.meta.pagination);
    assert.equal(body.meta.pagination.collection, "subnets");
    assert.equal(body.meta.pagination.limit, 1);
    assert.equal(body.meta.pagination.sort, "netuid");
  });

  test("projects list rows with ?fields while preserving pagination and filters", async () => {
    const response = await handleRequest(
      new Request(
        "https://metagraph.sh/api/v1/subnets?domain=inference&fields=netuid,name,slug&limit=2&sort=netuid",
      ),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(ProjectedSubnetsArtifactSchema),
    );
    assert.ok(body.meta.pagination);
    assertObject(body.meta.projection);
    assert.equal(body.meta.pagination.collection, "subnets");
    assert.ok(body.meta.pagination.returned > 0);
    assert.ok(body.meta.pagination.returned <= 2);
    assert.deepEqual(body.meta.projection.fields, ["netuid", "name", "slug"]);
    assert.equal(body.data.subnets.length, body.meta.pagination.returned);
    assert.deepEqual(Object.keys(body.data.subnets[0]).sort(), [
      "name",
      "netuid",
      "slug",
    ]);
    assert.equal("categories" in body.data.subnets[0], false);
  });

  test("returns deterministic API errors", async () => {
    const post = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets", { method: "POST" }),
      env as unknown as Env,
      {},
    );
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD, OPTIONS");
    assert.equal(
      post.headers.get("x-metagraph-error-code"),
      "method_not_allowed",
    );

    const missingRoute = await handleRequest(
      new Request("https://metagraph.sh/api/v1/nope"),
      env as unknown as Env,
      {},
    );
    assert.equal(missingRoute.status, 404);
    const missingRouteBody = await parseJsonBody(
      missingRoute,
      ErrorEnvelopeSchema,
    );
    assert.equal(missingRouteBody.error.code, "not_found");

    const missingArtifact = await handleRequest(
      new Request("https://metagraph.sh/api/v1/subnets/999999"),
      env as unknown as Env,
      {},
    );
    assert.equal(missingArtifact.status, 404);
    const missingArtifactBody = await parseJsonBody(
      missingArtifact,
      ErrorEnvelopeSchema,
    );
    assert.equal(missingArtifactBody.meta.artifact_path, undefined);
    assert.doesNotMatch(
      missingArtifactBody.error.message,
      /\/metagraph\/|\.json/,
    );

    const noAssets = await handleRequest(
      new Request("https://metagraph.sh/anything"),
      {} as unknown as Env,
      {},
    );
    assert.equal(noAssets.status, 404);
    const noAssetsBody = await parseJsonBody(noAssets, ErrorEnvelopeSchema);
    assert.equal(noAssetsBody.error.code, "not_found");

    const staticFallback = await handleRequest(
      new Request("https://metagraph.sh/static.json"),
      {
        ASSETS: {
          async fetch() {
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(staticFallback.status, 200);
  });

  test("falls back to R2 using KV latest pointer", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/changelog"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_CONTROL: {
          async get(key: string) {
            assert.equal(key, "metagraph:latest");
            return { latest_prefix: "latest/" };
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            assert.equal(key, "latest/changelog.json");
            return {
              async json() {
                return {
                  schema_version: 1,
                  contract_version: CONTRACT_VERSION,
                  generated_at: "1970-01-01T00:00:00.000Z",
                  source: "generated-artifact-diff",
                  artifacts: { added: [], modified: [], removed: [] },
                  subnets: { added: [], removed: [], renamed: [] },
                  summary: {
                    artifact_added_count: 0,
                    artifact_modified_count: 0,
                    artifact_removed_count: 0,
                    coverage_delta: null,
                    netuid_added_count: 0,
                    netuid_removed_count: 0,
                    netuid_renamed_count: 0,
                  },
                };
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const responseBody = await parseJsonBody(
      response,
      successEnvelopeSchema(meta.ChangelogArtifactSchema),
    );
    assert.equal(responseBody.meta.source, "r2");

    const r2Miss = await handleRequest(
      new Request("https://metagraph.sh/api/v1/changelog"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_CONTROL: {
          async get() {
            throw new Error("kv unavailable");
          },
        },
        METAGRAPH_R2_LATEST_PREFIX: "latest/",
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            assert.equal(key, "latest/changelog.json");
            return null;
          },
        },
      } as unknown as Env,
      {},
    );
    assert.equal(r2Miss.status, 404);
    const r2MissBody = await parseJsonBody(r2Miss, ErrorEnvelopeSchema);
    assert.equal(r2MissBody.error.code, "artifact_not_found");
  });

  test("serves operational endpoint indexes from R2", async () => {
    const r2KeysRequested: string[] = [];
    // This storage-routing fixture has no surface identity. A complete endpoint
    // would activate the independent live-health overlay and change provenance.
    const StoredEndpointIndexFixtureSchema =
      endpoints.EndpointsArtifactSchema.extend({
        endpoints: detail.EndpointResourceSchema.pick({
          id: true,
          status: true,
          provider: true,
        }).array(),
      });
    const endpointArtifact = {
      schema_version: 1,
      generated_at: "1970-01-01T00:00:00.000Z",
      source: "fixture",
      summary: {
        endpoint_count: 1,
        monitored_count: 1,
        pool_eligible_count: 0,
      },
      endpoints: [
        {
          id: "endpoint-r2",
          status: "ok",
          provider: "r2",
        },
      ],
    };
    const response = await handleRequest(
      new Request("https://metagraph.sh/api/v1/endpoints"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            r2KeysRequested.push(key);
            assert.equal(key, "latest/endpoints.json");
            return {
              async json() {
                return endpointArtifact;
              },
            };
          },
        },
      } as unknown as Env,
      {},
    );

    assert.equal(response.status, 200);
    const body = await parseJsonBody(
      response,
      successEnvelopeSchema(StoredEndpointIndexFixtureSchema),
    );
    assert.equal(body.meta.source, "r2");
    assert.deepEqual(r2KeysRequested, ["latest/endpoints.json"]);
    assert.equal(body.data.endpoints[0].id, "endpoint-r2");

    const missing = await handleRequest(
      new Request("https://metagraph.sh/api/v1/endpoints"),
      {
        ASSETS: {
          async fetch() {
            return new Response("not found", { status: 404 });
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            r2KeysRequested.push(key);
            assert.equal(key, "latest/endpoints.json");
            return null;
          },
        },
      } as unknown as Env,
      {},
    );

    assert.equal(missing.status, 404);
    const missingBody = await parseJsonBody(missing, ErrorEnvelopeSchema);
    assert.equal(missingBody.error.code, "artifact_not_found");
  });

  test("keeps RPC proxy disabled and blocks unsafe methods", async () => {
    const wrongMethod = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", { method: "GET" }),
      env as unknown as Env,
      {},
    );
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "POST, OPTIONS");

    const disabled = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", { method: "POST" }),
      env as unknown as Env,
      {},
    );
    assert.equal(disabled.status, 501);
    const disabledBody = await parseJsonBody(disabled, ErrorEnvelopeSchema);
    assert.equal(disabledBody.error.code, "rpc_proxy_disabled");

    const invalid = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: "{not json",
      }),
      { ...env, METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(invalid.status, 400);

    const invalidRequest = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify([{ method: "chain_getHeader" }]),
      }),
      { ...env, METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(invalidRequest.status, 400);
    const invalidRequestBody = await parseJsonBody(
      invalidRequest,
      ErrorEnvelopeSchema,
    );
    assert.equal(invalidRequestBody.error.code, "rpc_invalid_request");

    const blocked = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "author_submitExtrinsic",
          params: [],
        }),
      }),
      { ...env, METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(blocked.status, 403);
    const blockedBody = await parseJsonBody(blocked, ErrorEnvelopeSchema);
    assert.equal(blockedBody.error.code, "rpc_method_blocked");

    const tooLargeByHeader = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        headers: { "content-length": "70000" },
        body: "{}",
      }),
      { ...env, METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(tooLargeByHeader.status, 413);

    const tooLargeByBody = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          method: "chain_getHeader",
          payload: "x".repeat(70000),
        }),
      }),
      { ...env, METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(tooLargeByBody.status, 413);
  });

  test("reports RPC pool artifact and endpoint availability failures", async () => {
    const noPoolArtifact = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "chain_getHeader",
          params: [],
        }),
      }),
      { METAGRAPH_ENABLE_RPC_PROXY: "true" } as unknown as Env,
      {},
    );
    assert.equal(noPoolArtifact.status, 404);
    const noPoolArtifactBody = await parseJsonBody(
      noPoolArtifact,
      ErrorEnvelopeSchema,
    );
    assert.equal(
      noPoolArtifactBody.meta.artifact_path,
      "/metagraph/rpc/pools.json",
    );

    const noEligibleEndpoint = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "chain_getHeader",
          params: [],
        }),
      }),
      {
        METAGRAPH_ENABLE_RPC_PROXY: "true",
        METAGRAPH_ARCHIVE: r2ArchiveFixture({
          "rpc/pools.json": {
            schema_version: 1,
            generated_at: "1970-01-01T00:00:00.000Z",
            pools: [
              {
                id: "finney-rpc",
                endpoints: [{ id: "bad", pool_eligible: false }],
              },
            ],
          },
        }),
      } as unknown as Env,
      {},
    );
    assert.equal(noEligibleEndpoint.status, 503);

    const originalFetch = globalThis.fetch;
    let unsafeFetchCalled = false;
    globalThis.fetch = async () => {
      unsafeFetchCalled = true;
      throw new Error("unsafe endpoint should not be fetched");
    };

    try {
      for (const unsafeUrl of [
        "http://127.0.0.1:9650/internal",
        "http://10.0.0.2:9650/internal",
        "http://169.254.169.254/latest/meta-data",
      ]) {
        const unsafeEndpoint = await handleRequest(
          new Request("https://metagraph.sh/rpc/v1/finney", {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "chain_getHeader",
              params: [],
            }),
          }),
          {
            METAGRAPH_ENABLE_RPC_PROXY: "true",
            METAGRAPH_ARCHIVE: r2ArchiveFixture({
              "rpc/pools.json": {
                schema_version: 1,
                generated_at: "1970-01-01T00:00:00.000Z",
                pools: [
                  {
                    id: "finney-rpc",
                    endpoints: [
                      {
                        id: "unsafe",
                        pool_eligible: true,
                        provider: "fixture",
                        url: unsafeUrl,
                      },
                    ],
                  },
                ],
              },
            }),
          } as unknown as Env,
          {},
        );
        assert.equal(unsafeEndpoint.status, 502);
        const unsafeEndpointBody = await parseJsonBody(
          unsafeEndpoint,
          ErrorEnvelopeSchema,
        );
        assert.equal(unsafeEndpointBody.error.code, "rpc_endpoint_unsafe");
      }
      assert.equal(unsafeFetchCalled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects unsafe RPC upstreams and falls back to the next trusted endpoint", async () => {
    const originalFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    globalThis.fetch = async (url, init) => {
      fetchedUrls.push(String(url));
      assert.equal(init!.method, "POST");
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    const rpcRequest = () =>
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "chain_getHeader",
          params: [],
        }),
      });

    const poolEnv = (endpoints: Row[]) => ({
      METAGRAPH_ENABLE_RPC_PROXY: "true",
      METAGRAPH_ARCHIVE: r2ArchiveFixture({
        "rpc/pools.json": {
          schema_version: 1,
          generated_at: "1970-01-01T00:00:00.000Z",
          pools: [{ id: "finney-rpc", endpoints }],
        },
      }),
    });

    try {
      const unsafeOnlyCases = [
        null,
        "http://bittensor-finney.api.onfinality.io/public",
        "https://localhost/internal",
        "https://metadata.localhost/internal",
        "https://bittensor-finney.api.onfinality.io.evil.example/public",
        "not a url",
      ];

      for (const unsafeUrl of unsafeOnlyCases) {
        const response = await handleRequest(
          rpcRequest(),
          poolEnv([
            {
              id: "unsafe",
              pool_eligible: true,
              provider: "fixture",
              url: unsafeUrl,
            },
          ]) as unknown as Env,
          {},
        );
        assert.equal(response.status, 502);
        const responseBody = await parseJsonBody(response, ErrorEnvelopeSchema);
        assert.equal(responseBody.error.code, "rpc_endpoint_unsafe");
      }

      const response = await handleRequest(
        rpcRequest(),
        poolEnv([
          {
            id: "unsafe",
            pool_eligible: true,
            provider: "fixture",
            url: "https://localhost/internal",
          },
          {
            id: "safe",
            pool_eligible: true,
            provider: "fixture",
            url: "https://bittensor-finney.api.onfinality.io/public",
          },
        ]) as unknown as Env,
        {},
      );

      assert.equal(response.status, 200);
      assert.deepEqual(fetchedUrls, [
        "https://bittensor-finney.api.onfinality.io/public",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("proxies explicitly enabled safe RPC methods through eligible pools", async () => {
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = async (_url, init) => {
      called = true;
      assert.equal(init!.method, "POST");
      const method = JSON.parse(init!.body as string).method;
      assert.equal(["chain_getHeader", "system_health"].includes(method), true);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { number: "0x1" } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    try {
      const rpcPoolArtifact = {
        schema_version: 1,
        contract_version: CONTRACT_VERSION,
        generated_at: "1970-01-01T00:00:00.000Z",
        pools: [
          {
            id: "finney-rpc",
            endpoints: [
              {
                id: "fixture-rpc",
                pool_eligible: true,
                provider: "fixture",
                status: "ok",
                url: "https://bittensor-finney.api.onfinality.io/public",
              },
            ],
          },
          {
            id: "finney-wss",
            endpoints: [
              {
                id: "fixture-wss",
                pool_eligible: true,
                provider: "fixture",
                status: "ok",
                url: "wss://lite.chain.opentensor.ai:443",
              },
            ],
          },
        ],
      };
      const proxyEnv = {
        ...env,
        METAGRAPH_ENABLE_RPC_PROXY: "true",
        ASSETS: {
          async fetch(request: Request) {
            const url = new URL(request.url);
            if (url.pathname === "/metagraph/rpc/pools.json") {
              return Response.json(rpcPoolArtifact);
            }
            return env.ASSETS.fetch(request);
          },
        },
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            assert.equal(key, "latest/rpc/pools.json");
            return {
              async json() {
                return rpcPoolArtifact;
              },
            };
          },
        },
      };
      const response = await handleRequest(
        new Request("https://metagraph.sh/rpc/v1/finney", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "chain_getHeader",
            params: [],
          }),
        }),
        proxyEnv as unknown as Env,
        {},
      );
      assert.equal(response.status, 200);
      assert.equal(called, true);
      assert.ok(response.headers.get("x-metagraph-rpc-provider"));
      // The proxy's rate-limit and x-metagraph-rpc-* headers must be CORS-readable.
      assert.equal(
        response.headers.get("access-control-expose-headers"),
        EXPOSED_RESPONSE_HEADERS_VALUE,
      );

      // The /wss route targets WebSocket-only endpoints that cannot be
      // HTTP-POSTed, so it is rejected with a clean 400 rather than proxied.
      const wssResponse = await handleRequest(
        new Request("https://metagraph.sh/rpc/v1/wss", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "system_health",
            params: [],
          }),
        }),
        proxyEnv as unknown as Env,
        {},
      );
      assert.equal(wssResponse.status, 400);
      const wssResponseBody = await parseJsonBody(
        wssResponse,
        ErrorEnvelopeSchema,
      );
      assert.equal(wssResponseBody.error.code, "rpc_websocket_unsupported");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("applies supported query filters across artifact families", async () => {
    // health/latest.json is no longer generated (live-only health); derive the
    // history date from a stable committed artifact's generated_at instead.
    const subnetsObject = await env.METAGRAPH_ARCHIVE.get(
      "latest/subnets.json",
    );
    assert.ok(subnetsObject);
    const latestHealthHistoryDate = subnets.SubnetsArtifactSchema.parse(
      await subnetsObject.json(),
    ).generated_at.slice(0, 10);
    function checkRoute<Schema extends z.ZodType>(
      url: string,
      schema: Schema,
      predicate: (body: z.output<Schema>) => boolean,
    ) {
      return async () => {
        const response = await handleRequest(
          new Request(url),
          env as unknown as Env,
          {},
        );
        assert.equal(response.status, 200, url);
        const body = await parseJsonBody(response, schema);
        assert.equal(predicate(body), true, url);
      };
    }
    const checks = [
      checkRoute(
        "https://metagraph.sh/api/v1/subnets?netuid=7",
        successEnvelopeSchema(subnets.SubnetsArtifactSchema),
        (body) => body.data.subnets.every((row) => row.netuid === 7),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/surfaces?kind=openapi",
        successEnvelopeSchema(endpoints.SurfacesArtifactSchema),
        (body) => body.data.surfaces.every((row) => row.kind === "openapi"),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/providers?authority=official",
        successEnvelopeSchema(providers.ProvidersArtifactSchema),
        (body) =>
          body.data.providers.every((row) => row.authority === "official"),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/candidates?state=schema-valid",
        successEnvelopeSchema(candidateSchemas.CandidatesArtifactSchema),
        (body) =>
          body.data.candidates.every((row) => row.state === "schema-valid"),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/curation?coverage_level=probed",
        successEnvelopeSchema(curation.CurationArtifactSchema),
        (body) =>
          body.data.curation.every((row) => row.coverage_level === "probed"),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/gaps?curation_level=adapter-backed",
        successEnvelopeSchema(curation.GapsArtifactSchema),
        (body) =>
          body.data.gaps.every(
            (row) => row.curation_level === "adapter-backed",
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/profiles?curation_level=adapter-backed",
        successEnvelopeSchema(profiles.SubnetProfilesArtifactSchema),
        (body) =>
          body.data.profiles.length > 0 &&
          body.data.profiles.every(
            (row) => row.curation_level === "adapter-backed",
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/evidence?q=allways",
        successEnvelopeSchema(candidateSchemas.EvidenceLedgerArtifactSchema),
        (body) => body.data.claims.length > 0,
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/source-snapshots?q=native",
        successEnvelopeSchema(evidence.SourceSnapshotsArtifactSchema),
        (body) => body.data.sources.length > 0,
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/search?q=allways",
        successEnvelopeSchema(evidence.SearchArtifactSchema),
        (body) => body.data.documents.length > 0,
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/subnets?limit=2&sort=netuid&order=desc",
        successEnvelopeSchema(subnets.SubnetsArtifactSchema),
        (body) =>
          body.data.subnets.length === 2 &&
          body.meta.pagination?.returned === 2 &&
          body.meta.pagination.next_cursor === 2 &&
          body.data.subnets[0].netuid > body.data.subnets[1].netuid,
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/subnets/7/surfaces?kind=subnet-api&limit=3",
        successEnvelopeSchema(endpoints.SubnetSurfacesArtifactSchema),
        (body) =>
          body.data.surfaces.length <= 3 &&
          body.data.surfaces.every(
            (surface) => surface.netuid === 7 && surface.kind === "subnet-api",
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/subnets/7/candidates?limit=2",
        successEnvelopeSchema(candidateSchemas.SubnetCandidatesArtifactSchema),
        (body) =>
          body.data.candidates.length <= 2 &&
          body.data.candidates.every((candidate) => candidate.netuid === 7),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/adapter-candidates?recommended_adapter_kind=generic-openapi-or-custom",
        successEnvelopeSchema(enrichment.ReviewAdapterCandidatesArtifactSchema),
        (body) =>
          body.data.candidates.length > 0 &&
          body.data.candidates.every(
            (candidate) =>
              candidate.recommended_adapter_kind ===
              "generic-openapi-or-custom",
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/adapter-candidates?operational_kinds=openapi",
        successEnvelopeSchema(enrichment.ReviewAdapterCandidatesArtifactSchema),
        (body) =>
          body.data.candidates.length > 0 &&
          body.data.candidates.every((candidate) =>
            candidate.operational_kinds.includes("openapi"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/adapter-candidates?reason_codes=existing-adapter",
        successEnvelopeSchema(enrichment.ReviewAdapterCandidatesArtifactSchema),
        (body) =>
          body.data.candidates.length > 0 &&
          body.data.candidates.every((candidate) =>
            candidate.reason_codes.includes("existing-adapter"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/profile-completeness?identity_level=partial",
        successEnvelopeSchema(review.ReviewProfileCompletenessArtifactSchema),
        (body) =>
          body.data.profiles.length > 0 &&
          body.data.profiles.every(
            (profile) => profile.identity_level === "partial",
          ),
      ),
      checkRoute(
        // identity_promotion is a transient, drainable queue — once every
        // subnet's source-repo identity is curated it is legitimately empty
        // (as the SN20/53/89/95… enrichment did). Assert the filter only ever
        // returns matching profiles, not that any remain.
        "https://metagraph.sh/api/v1/review/profile-completeness?identity_promotion_kinds=source-repo&sort=identity_promotion_kind_count&order=desc",
        successEnvelopeSchema(review.ReviewProfileCompletenessArtifactSchema),
        (body) =>
          Array.isArray(body.data.profiles) &&
          body.data.profiles.every((profile) =>
            profile.identity_promotion_kinds.includes("source-repo"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/enrichment-queue?identity_level=partial",
        successEnvelopeSchema(enrichment.ReviewEnrichmentQueueArtifactSchema),
        (body) =>
          body.data.queue.length > 0 &&
          body.data.queue.every((entry) => entry.identity_level === "partial"),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/enrichment-queue?direct_submission_kinds=openapi",
        successEnvelopeSchema(enrichment.ReviewEnrichmentQueueArtifactSchema),
        (body) =>
          body.data.queue.length > 0 &&
          body.data.queue.every((entry) =>
            entry.direct_submission_kinds.includes("openapi"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/enrichment-queue?missing_kinds=source-repo",
        successEnvelopeSchema(enrichment.ReviewEnrichmentQueueArtifactSchema),
        (body) =>
          body.data.queue.length > 0 &&
          body.data.queue.every((entry) =>
            entry.missing_kinds.includes("source-repo"),
          ),
      ),
      // #6240: missing_kinds must filter the review-gap queue too.
      checkRoute(
        "https://metagraph.sh/api/v1/review/gaps?missing_kinds=openapi",
        successEnvelopeSchema(review.ReviewGapPrioritiesArtifactSchema),
        (body) =>
          body.data.priorities.length > 0 &&
          body.data.priorities.every((entry) =>
            entry.missing_kinds.includes("openapi"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/subnets/1/gaps?missing_kinds=sse",
        successEnvelopeSchema(review.SubnetGapsArtifactSchema),
        (body) =>
          body.data.priorities.every((entry) =>
            entry.missing_kinds.includes("sse"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/enrichment-evidence?missing_kinds=openapi",
        successEnvelopeSchema(
          enrichment.ReviewEnrichmentEvidenceArtifactSchema,
        ),
        (body) =>
          body.data.entries.length > 0 &&
          body.data.entries.every((entry) =>
            entry.missing_kinds.includes("openapi"),
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/review/enrichment-targets?target_type=surface-candidate&kind=openapi",
        successEnvelopeSchema(enrichment.ReviewEnrichmentTargetsArtifactSchema),
        (body) =>
          body.data.targets.length > 0 &&
          body.data.targets.every(
            (target) =>
              target.target_type === "surface-candidate" &&
              target.kind === "openapi",
          ),
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/subnets/7/health?status=ok",
        successEnvelopeSchema(healthSchemas.HealthSubnetArtifactSchema),
        (body) =>
          body.data.surfaces.every(
            (surface) => surface.netuid === 7 && surface.status === "ok",
          ),
      ),
      checkRoute(
        `https://metagraph.sh/api/v1/health/history/${latestHealthHistoryDate}?limit=2`,
        successEnvelopeSchema(healthSchemas.HealthHistoryArtifactSchema),
        (body) =>
          body.data.date === latestHealthHistoryDate &&
          body.data.surfaces.length <= 2 &&
          body.meta.pagination?.collection === "surfaces",
      ),
      checkRoute(
        "https://metagraph.sh/api/v1/providers/allways",
        successEnvelopeSchema(providers.ProviderArtifactSchema),
        (body) => body.data.provider.id === "allways",
      ),
    ];
    for (const check of checks) await check();
  });

  test("rejects malformed documented query parameters", async () => {
    const routes = [
      "https://metagraph.sh/api/v1/subnets?limit=0",
      "https://metagraph.sh/api/v1/subnets?cursor=-1",
      "https://metagraph.sh/api/v1/subnets?order=sideways",
      "https://metagraph.sh/api/v1/subnets?sort=unknown_field",
      "https://metagraph.sh/api/v1/subnets?fields=netuid,unknown_field",
      "https://metagraph.sh/api/v1/subnets?netuid=not-a-number",
      "https://metagraph.sh/api/v1/subnets?coverage_level=fake",
      "https://metagraph.sh/api/v1/candidates?state=approved",
      "https://metagraph.sh/api/v1/review/adapter-candidates?recommended_adapter_kind=generic",
      "https://metagraph.sh/api/v1/review/profile-completeness?identity_level=unknown",
      "https://metagraph.sh/api/v1/review/enrichment-queue?direct_submission_kinds=seed-node",
      "https://metagraph.sh/api/v1/review/enrichment-queue?identity_level=unknown",
      "https://metagraph.sh/api/v1/review/enrichment-evidence?missing_kinds=seed-node",
      "https://metagraph.sh/api/v1/review/enrichment-targets?target_type=unknown",
      "https://metagraph.sh/api/v1/subnets/7/health?status=alive",
      // #6240: the new missing_kinds filter rejects an off-vocabulary kind through the same enum path
      // its enrichment-queue/enrichment-targets siblings already use -- no new error shape.
      "https://metagraph.sh/api/v1/review/gaps?missing_kinds=seed-node",
    ];

    for (const url of routes) {
      const response = await handleRequest(
        new Request(url),
        env as unknown as Env,
        {},
      );
      assert.equal(response.status, 400, url);
      assert.equal(
        response.headers.get("x-metagraph-error-code"),
        "invalid_query",
      );
      const responseBody = await parseJsonBody(response, ErrorEnvelopeSchema);
      assert.equal(responseBody.error.code, "invalid_query");
    }
  });

  test("rejects unknown list query parameters before overlay cache reads", async () => {
    const store = new Map();
    const cachePutKeys: string[] = [];
    let r2Gets = 0;
    const originalCaches = globalWithCaches.caches;
    globalWithCaches.caches = {
      default: {
        async match(request: Request) {
          return store.get(request.url)?.clone();
        },
        async put(request: Request, response: Response) {
          cachePutKeys.push(request.url);
          store.set(request.url, response.clone());
        },
      },
    };
    const endpointArtifact = {
      schema_version: 1,
      generated_at: "1970-01-01T00:00:00.000Z",
      endpoints: [
        {
          id: "endpoint-cache",
          kind: "axon",
          netuid: 1,
          provider: "cache-test",
          status: "ok",
          surface_id: "surface-cache",
        },
      ],
    };
    const overlayEnv = {
      ...env,
      METAGRAPH_CONTROL: {
        async get(key: string) {
          if (key === "health:meta") {
            return { last_run_at: "2026-06-18T00:00:00.000Z" };
          }
          if (key === "health:current") {
            return {
              last_run_at: "2026-06-18T00:00:00.000Z",
              surfaces: [],
              subnets: [],
            };
          }
          return null;
        },
      },
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          r2Gets += 1;
          assert.equal(key, "latest/endpoints.json");
          return {
            async json() {
              return endpointArtifact;
            },
          };
        },
      },
    };
    const ctx = { waitUntil: (promise: Promise<unknown>) => promise };
    try {
      const first = await handleRequest(
        new Request("https://metagraph.sh/api/v1/endpoints?junk=a"),
        overlayEnv as unknown as Env,
        ctx,
      );
      await Promise.resolve();
      const second = await handleRequest(
        new Request("https://metagraph.sh/api/v1/endpoints?junk=b"),
        overlayEnv as unknown as Env,
        ctx,
      );
      assert.equal(first.status, 400);
      assert.equal(second.status, 400);
      const firstBody = await parseJsonBody(first, ErrorEnvelopeSchema);
      assert.equal(firstBody.meta.parameter, "junk");
      const secondBody = await parseJsonBody(second, ErrorEnvelopeSchema);
      assert.equal(secondBody.meta.parameter, "junk");
      assert.equal(r2Gets, 0, "invalid list queries do not read R2 overlays");
      assert.equal(store.size, 0, "invalid list queries are not cached");
      assert.deepEqual(cachePutKeys, []);
    } finally {
      globalWithCaches.caches = originalCaches;
    }
  });

  test("edge-caches pure static-artifact GETs but never live-overlay routes", async () => {
    const store = new Map();
    let puts = 0;
    let matchHits = 0;
    const originalCaches = globalWithCaches.caches;
    globalWithCaches.caches = {
      default: {
        async match(request: Request) {
          const cached = store.get(request.url);
          if (cached) matchHits += 1;
          return cached ? cached.clone() : undefined;
        },
        async put(request: Request, response: Response) {
          puts += 1;
          store.set(request.url, response.clone());
        },
      },
    };
    const ctx = { waitUntil: (promise: Promise<unknown>) => promise };
    try {
      // Pure static-artifact route: cached on first GET, served on repeat.
      const first = await handleRequest(
        new Request("https://metagraph.sh/api/v1/schemas"),
        env as unknown as Env,
        ctx,
      );
      await Promise.resolve();
      const firstBody = await first.text();
      const etag = requiredHeader(first, "etag");
      assert.equal(first.status, 200);
      assert.equal(puts, 1, "a pure-artifact 200 GET should be cached");
      assert.equal(matchHits, 0, "first GET is a cache miss");

      const second = await handleRequest(
        new Request("https://metagraph.sh/api/v1/schemas"),
        env as unknown as Env,
        ctx,
      );
      assert.equal(matchHits, 1, "repeat GET is served from the edge cache");
      assert.equal(await second.text(), firstBody);

      // Conditional GET against the cached weak ETag → 304 (no body).
      const conditional = await handleRequest(
        new Request("https://metagraph.sh/api/v1/schemas", {
          headers: { "if-none-match": etag },
        }),
        env as unknown as Env,
        ctx,
      );
      assert.equal(conditional.status, 304);
      assert.equal(await conditional.text(), "");

      // Live-overlay route MUST NOT be cached — live status stays fresh.
      const putsBeforeHealth = puts;
      const health = await handleRequest(
        new Request("https://metagraph.sh/api/v1/health"),
        env as unknown as Env,
        ctx,
      );
      await Promise.resolve();
      assert.equal(health.status, 200);
      assert.equal(
        puts,
        putsBeforeHealth,
        "live-overlay routes (health) must never be edge-cached",
      );

      // Live-overlay fallback routes must also avoid the edge cache when KV/D1
      // live data is cold and the handler serves the static artifact.
      const putsBeforeColdFallback = puts;
      const hitsBeforeColdFallback = matchHits;
      const coldOverlayEnv = {
        ...env,
        METAGRAPH_ARCHIVE: r2ArchiveFixture({
          "rpc-endpoints.json": {
            endpoints: [{ id: "archive-rpc", status: "unknown" }],
            generated_at: "1970-01-01T00:00:00.000Z",
          },
        }),
      };
      const rpcEndpoints = await handleRequest(
        new Request("https://metagraph.sh/api/v1/rpc/endpoints"),
        coldOverlayEnv as unknown as Env,
        ctx,
      );
      await Promise.resolve();
      assert.equal(rpcEndpoints.status, 200);
      assert.equal(
        puts,
        putsBeforeColdFallback,
        "cold live-overlay fallbacks must not be edge-cached",
      );
      assert.equal(
        matchHits,
        hitsBeforeColdFallback,
        "cold live-overlay fallbacks must bypass edge-cache lookup",
      );

      // Non-GET requests are never cached.
      const putsBeforeHead = puts;
      await handleRequest(
        new Request("https://metagraph.sh/api/v1/schemas", { method: "HEAD" }),
        env as unknown as Env,
        ctx,
      );
      await Promise.resolve();
      assert.equal(puts, putsBeforeHead, "non-GET requests must not be cached");
    } finally {
      globalWithCaches.caches = originalCaches;
    }
  });
});

describe("Agent discovery surfaces", () => {
  test("homepage serves HTML with RFC 8288 Link headers (no env needed)", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/"),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.match(requiredHeader(response, "content-type"), /text\/html/);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const link = requiredHeader(response, "link");
    assert.match(link, /rel="api-catalog"/);
    assert.match(link, /rel="service-desc"/);
    assert.match(link, /rel="service-doc"/);
    assert.match(await response.text(), /metagraphed API/);
  });

  test("homepage HEAD returns the Link header with an empty body", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/", { method: "HEAD" }),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.match(requiredHeader(response, "link"), /rel="api-catalog"/);
    assert.equal(await response.text(), "");
  });

  test("/.well-known/api-catalog is a valid RFC 9727 linkset", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/.well-known/api-catalog"),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "application/linkset+json",
    );
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const body: unknown = await response.json();
    assertObject(body);
    const linkset = body.linkset;
    assertArray(linkset);
    const context = linkset[0];
    assertObject(context);
    const descriptors = context["service-desc"];
    assertArray(descriptors);
    const descriptor = descriptors[0];
    assertObject(descriptor);
    const documents = context["service-doc"];
    assertArray(documents);
    const document = documents[0];
    assertObject(document);
    const statuses = context.status;
    assertArray(statuses);
    const status = statuses[0];
    assertObject(status);
    // Anchor + the relations the API-catalog spec requires (service-desc,
    // service-doc); each target carries an absolute href on the request origin.
    assert.equal(context.anchor, "https://api.metagraph.sh/api/v1");
    assert.equal(
      descriptor.href,
      "https://api.metagraph.sh/metagraph/openapi.json",
    );
    assert.equal(document.href, "https://api.metagraph.sh/llms.txt");
    assert.ok(
      documents.some((entry) => {
        assertObject(entry);
        return entry.href === "https://api.metagraph.sh/agent-workflows.md";
      }),
    );
    assert.equal(status.href, "https://api.metagraph.sh/health");
  });

  test("api-catalog hrefs are canonical (api.metagraph.sh), not the request host", async () => {
    // The apex (metagraph.sh) routes /.well-known/* to this worker too, so both
    // the linkset body AND the HTTP Link header must reference the real API host
    // regardless of which host served the request — origin-relative refs would
    // resolve to metagraph.sh (the wrong host).
    const response = await handleRequest(
      new Request("https://metagraph.sh/.well-known/api-catalog"),
      {} as unknown as Env,
      {},
    );
    const body: unknown = await response.json();
    assertObject(body);
    const linkset = body.linkset;
    assertArray(linkset);
    const context = linkset[0];
    assertObject(context);
    const descriptors = context["service-desc"];
    assertArray(descriptors);
    const descriptor = descriptors[0];
    assertObject(descriptor);
    assert.equal(context.anchor, "https://api.metagraph.sh/api/v1");
    assert.equal(
      descriptor.href,
      "https://api.metagraph.sh/metagraph/openapi.json",
    );
    const link = requiredHeader(response, "link");
    assert.match(
      link,
      /<https:\/\/api\.metagraph\.sh\/metagraph\/openapi\.json>; rel="service-desc"/,
    );
    // No origin-relative refs that would resolve to the apex host.
    assert.doesNotMatch(link, /<\/[a-z.]/);
  });

  test("serves OpenAI tool specs as a paste-ready function array", async () => {
    const response = await handleRequest(
      new Request(
        "https://api.metagraph.sh/.well-known/agent-tools/openai.json",
      ),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const tools: unknown = await response.json();
    assertArray(tools);
    assert.ok(tools.length >= 14);
    for (const tool of tools) {
      assertObject(tool);
      assert.equal(tool.type, "function");
      const definition = tool.function;
      assertObject(definition);
      assert.equal(typeof definition.name, "string");
      assert.equal(typeof definition.description, "string");
      const parameters = definition.parameters;
      assertObject(parameters);
      assert.equal(parameters.type, "object");
    }
  });

  test("serves Anthropic tool specs with input_schema", async () => {
    const response = await handleRequest(
      new Request(
        "https://api.metagraph.sh/.well-known/agent-tools/anthropic.json",
      ),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const tools: unknown = await response.json();
    assertArray(tools);
    for (const tool of tools) {
      assertObject(tool);
      assert.equal(typeof tool.name, "string");
      const inputSchema = tool.input_schema;
      assertObject(inputSchema);
      assert.equal(inputSchema.type, "object");
      assert.equal("parameters" in tool, false);
    }
  });

  test("agent-tools index points at the MCP executor and is discoverable", async () => {
    const indexResponse = await handleRequest(
      new Request(
        "https://api.metagraph.sh/.well-known/agent-tools/index.json",
      ),
      {} as unknown as Env,
      {},
    );
    assert.equal(indexResponse.status, 200);
    const index: unknown = await indexResponse.json();
    assertObject(index);
    const executor = index.executor;
    assertObject(executor);
    const specs = index.specs;
    assertObject(specs);
    assertArray(index.tools);
    assert.equal(executor.endpoint, "https://api.metagraph.sh/mcp");
    assert.equal(executor.jsonrpc_method, "tools/call");
    assert.equal(
      specs.openai,
      "https://api.metagraph.sh/.well-known/agent-tools/openai.json",
    );
    assert.ok(index.tools.length >= 14);

    // The api-catalog linkset advertises the index under describedby.
    const catalog: unknown = await (
      await handleRequest(
        new Request("https://api.metagraph.sh/.well-known/api-catalog"),
        {} as unknown as Env,
        {},
      )
    ).json();
    assertObject(catalog);
    const linkset = catalog.linkset;
    assertArray(linkset);
    const context = linkset[0];
    assertObject(context);
    const descriptions = context.describedby;
    assertArray(descriptions);
    const describedby = descriptions.map((entry) => {
      assertObject(entry);
      return entry.href;
    });
    assert.ok(
      describedby.includes(
        "https://api.metagraph.sh/.well-known/agent-tools/index.json",
      ),
    );
  });

  test("agent-tools specs are served on the apex host too", async () => {
    const response = await handleRequest(
      new Request("https://metagraph.sh/.well-known/agent-tools/openai.json"),
      {} as unknown as Env,
      {},
    );
    assert.equal(response.status, 200);
    const tools: unknown = await response.json();
    assertArray(tools);
    assert.ok(tools.length >= 14);
  });

  test("routes /api/v1/icon to the icon proxy (allowlist-gated, no fetch on miss)", async () => {
    let fetched = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetched = true;
      return new Response("", { status: 200 });
    };
    try {
      // A syntactically valid host that is NOT in the artifact/env allowlist:
      // the proxy fails closed with a 404 and never reaches an upstream fetch.
      const response = await handleRequest(
        new Request(
          "https://api.metagraph.sh/api/v1/icon?host=definitely-not-allowlisted.example",
        ),
        env as unknown as Env,
        {},
      );
      assert.equal(response.status, 404);
      assert.equal(fetched, false);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

// GitHub OAuth (metagraphed#7151): confirms api.ts actually dispatches
// these two GET-only paths to src/github-oauth.ts's handlers -- the
// handlers' own logic (state validation, GitHub token exchange, the
// DATA_API upsert, error branches) is exhaustively covered directly in
// tests/github-oauth.test.ts; this only proves the routing wire-up. The
// shared `env` above has no OAUTH_KV, so both hit that handler's very
// first branch -- enough to prove the route reaches the right function
// without re-testing OAuth logic already covered elsewhere.
describe("GitHub OAuth route dispatch", () => {
  test("GET /authorize reaches handleAuthorizeRequest", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/authorize"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 503);
    assert.match(await response.text(), /oauth is not provisioned/);
  });

  test("POST /authorize reaches handleAuthorizeConsent", async () => {
    // #11569 made /authorize a two-step: GET renders the consent screen, POST
    // is the approval. This test previously asserted POST was NOT routed --
    // true then, and deliberately false now. The split is what stops merely
    // ARRIVING at the URL from starting a grant: a link, a prefetch or an
    // <img> pointed here renders a page instead.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/authorize", { method: "POST" }),
      env as unknown as Env,
      {},
    );
    // Same unprovisioned-deployment answer as the GET above, which is how we
    // know it reached the OAuth handler rather than falling through to a 404.
    assert.equal(response.status, 503);
    assert.match(await response.text(), /oauth is not provisioned/);
  });

  test("another verb on /authorize is still not routed", async () => {
    // The pair above widened the surface by exactly one verb. This holds the
    // rest of it shut, so a future handler cannot quietly claim DELETE.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/authorize", { method: "DELETE" }),
      env as unknown as Env,
      {},
    );
    assert.notEqual(response.status, 503);
  });

  test("POST /authorize/wallet reaches handleWalletAuthorize", async () => {
    // The consent screen's wallet answer (src/wallet-oauth.ts), whose own logic
    // tests/wallet-oauth.test.ts covers. Same unprovisioned-deployment answer
    // as the routes above, which is how we know it reached that handler.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/authorize/wallet", {
        method: "POST",
      }),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 503);
    assert.match(await response.text(), /oauth is not provisioned/);
  });

  test("another verb on /authorize/wallet is not routed", async () => {
    // POST only, like /authorize: arriving at the URL starts nothing.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/authorize/wallet"),
      env as unknown as Env,
      {},
    );
    assert.doesNotMatch(await response.text(), /oauth is not provisioned/);
  });

  test("GET /oauth/callback/github reaches handleGithubOAuthCallback", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/oauth/callback/github"),
      env as unknown as Env,
      {},
    );
    assert.equal(response.status, 503);
    assert.match(await response.text(), /oauth is not provisioned/);
  });
});
