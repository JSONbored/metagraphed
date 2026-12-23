import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, beforeEach, after, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgRateLimits } from "../src/pg-rate-limits.ts";
import { createPgDailyQuota } from "../src/pg-daily-quota.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import dataWorker from "../workers/data-api.ts";
import { handleRequest, DATA_TIERED_RATE_LIMIT } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { MCP_TIERED_RATE_LIMIT } from "../src/api-tiers.ts";
import { AI_TIERED_RATE_LIMIT } from "../src/ai-search.ts";
import { validateApiKey } from "../src/api-key-validation.ts";
import { resolveOAuthAccountTier } from "../src/oauth-account-tier.ts";
import { createNativeAuthControls } from "../src/native-auth-controls.ts";
import { withAiCapabilities } from "./helpers/ai-capabilities.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
let runtime: PgStoreRuntime;
const errors: unknown[] = [];
const stamp = Date.UTC(2026, 10, 4, 12);
const quotaInput = {
  accountId: 1,
  accountKind: "rpc" as const,
  cost: 1,
  limit: 10,
  nowMs: stamp,
};
const originalNow = Date.now;
const day = new Date(stamp).toISOString().slice(0, 10);
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const internalToken = "fixture-internal";
const quotaRoute = (env: object, body: object) =>
  dataWorker.fetch(
    new Request("https://data.example.com/api/v1/internal/keys/quota", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key-lookup-token": internalToken,
      },
      body: JSON.stringify(body),
    }),
    { ...env, API_KEY_LOOKUP_INTERNAL_TOKEN: internalToken } as DataApiEnv,
    ctx,
  );
const clientIp = "203.0.113.9",
  apiKey = "mg_aValidOpaqueUnkeyGeneratedSuffix";

function frontEnvironment(apiTier: "free" | "paid" = "paid") {
  const policies = [
    DATA_TIERED_RATE_LIMIT,
    MCP_TIERED_RATE_LIMIT,
    AI_TIERED_RATE_LIMIT,
  ].flatMap((config) => [
    config.anonymous,
    config.keyed,
    ...Object.values(config.tiers ?? {}),
  ]);
  const definitions = [
    ...new Map(
      policies.map((policy) => [
        policy.envVar,
        {
          binding: policy.envVar,
          limit: policy.limit,
          period: policy.windowSeconds as 60,
        },
      ]),
    ).values(),
  ];
  const controls = createNativeAuthControls(runtime, definitions, (error) =>
    errors.push(error),
  );
  const kv = controls.bindings.CONTROL_KV_STORE;
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let state = "active",
    modelCalls = 0;
  const env = withAiCapabilities({
    ...controls.bindings,
    METAGRAPH_CONTROL: {
      get() {
        throw new Error("legacy KV reached");
      },
    },
    API_KEY_LOOKUP_INTERNAL_TOKEN: internalToken,
    METAGRAPH_ENABLE_AI: "true",
    MODEL_STUB: {
      async run() {
        modelCalls += 1;
        throw new Error("model must not run");
      },
    },
    INDEX_STUB: {},
    DATA_API: {
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        const body =
          request.method === "POST"
            ? ((await request.clone().json()) as Record<string, unknown>)
            : undefined;
        calls.push({ path, body });
        if (path === "/api/v1/internal/keys/quota")
          return quotaRoute(
            { DAILY_QUOTA_STORE: controls.bindings.DAILY_QUOTA_STORE },
            body!,
          );
        if (path === "/api/v1/internal/keys/state")
          return Response.json({ state });
        if (path === "/api/v1/internal/accounts/github/tier")
          return Response.json({ found: true, tier: "paid" });
        if (path === "/api/v1/internal/keys/verify")
          return Response.json({
            valid: true,
            managed: true,
            keyId: "key_fixture",
            accountId: "42",
            tier: apiTier,
          });
        throw new Error(`Unexpected data request ${path}`);
      },
    },
  }) as unknown as Env;
  controls.assertEnvironment(env);
  return {
    env,
    kv,
    calls,
    controls,
    modelCalls: () => modelCalls,
    state: (value: string) => {
      state = value;
    },
  };
}

async function prime(binding: string, key: string, requests: number) {
  const policy = [
    DATA_TIERED_RATE_LIMIT,
    MCP_TIERED_RATE_LIMIT,
    AI_TIERED_RATE_LIMIT,
  ]
    .flatMap((config) => [
      config.anonymous,
      config.keyed,
      ...Object.values(config.tiers ?? {}),
    ])
    .find((item) => item.envVar === binding)!;
  await control.query(
    "INSERT INTO auth.rate_limit_policies(binding,request_limit,period_seconds) VALUES ($1,$2,$3) ON CONFLICT(binding) DO NOTHING",
    [binding, policy.limit, policy.windowSeconds],
  );
  await control.query(
    "INSERT INTO auth.rate_limit_buckets(binding,key,bucket_second,requests,expires_at) SELECT $1,$2,floor(extract(epoch FROM clock_timestamp()))::bigint,$3,floor(extract(epoch FROM clock_timestamp()))::bigint+61",
    [binding, Buffer.from(key), requests],
  );
}

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

describe(
  "native authentication controls on PostgreSQL 18.6",
  { concurrency: false },
  () => {
    before(async () => {
      await control.connect();
      assert.equal(
        (await control.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      await control.query(migration("0009_auth_kv.sql"));
      await control.query(migration("0010_account_state.sql"));
      assert.deepEqual(
        (
          await control.query(
            "SELECT column_name,data_type FROM information_schema.columns WHERE table_schema='app' AND table_name='api_quota_daily' AND column_name IN ('account_id','units_spent') ORDER BY column_name",
          )
        ).rows,
        [
          { column_name: "account_id", data_type: "numeric" },
          { column_name: "units_spent", data_type: "numeric" },
        ],
      );
      // Exercise the upgrade conversion too, not only the new load schema.
      await control.query(
        "ALTER TABLE app.api_quota_daily ALTER COLUMN account_id TYPE bigint, ALTER COLUMN units_spent TYPE bigint",
      );
      await control.query(migration("0028_auth_rate_limits.sql"));
      // The quota's typed table (0083), over the keys table it repoints.
      await control.query(migration("0066_account_api_keys.sql"));
      await control.query(migration("0083_users_and_usage.sql"));
      const connection = new URL(connectionString);
      connection.searchParams.set(
        "options",
        "-c default_transaction_isolation=repeatable\\ read",
      );
      runtime = createPgStoreRuntime({
        connectionString: connection.toString(),
        maxConnections: 8,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError(error) {
          errors.push(error);
        },
      });
    });
    beforeEach(async () => {
      Date.now = () => stamp;
      await control.query(
        "TRUNCATE auth.kv_entries,auth.rate_limit_buckets,auth.rate_limit_policies,app.users," +
          "app.rpc_accounts,app.github_accounts,app.api_quota_daily CASCADE",
      );
      // A quota row references its user: one of each kind for every id the
      // cases spend against.
      await control.query(
        "INSERT INTO app.users(kind, id, ss58, created_at) " +
          "SELECT 'rpc', g, 'fixture-' || g, now() FROM generate_series(1, 50) g",
      );
      await control.query(
        "INSERT INTO app.users(kind, id, github_user_id, github_login, created_at) " +
          "SELECT 'github', g, g, 'fixture-' || g, now() FROM generate_series(1, 50) g",
      );
      errors.length = 0;
    });
    after(async () => {
      Date.now = originalNow;
      await runtime?.close();
      await control.query(
        "DROP SCHEMA IF EXISTS auth CASCADE; DROP SCHEMA IF EXISTS app CASCADE",
      );
      await control.end();
    });

    it("serializes concurrent draws across independent limiters and separates bindings and UTF-8 keys", async () => {
      const definitions = [
        { binding: "FIRST", limit: 3, period: 60 as const },
        { binding: "SECOND", limit: 1, period: 10 as const },
      ];
      const a = createPgRateLimits(runtime, definitions, (error) =>
        errors.push(error),
      );
      const b = createPgRateLimits(runtime, definitions, (error) =>
        errors.push(error),
      );
      const values = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          (index % 2 ? a : b).bindings.FIRST.limit({ key: "caller\0λ" }),
        ),
      );
      assert.equal(values.filter((value) => value.success).length, 3);
      assert.deepEqual(errors, []);
      assert.equal(
        (await a.bindings.SECOND.limit({ key: "caller\0λ" })).success,
        true,
      );
      assert.equal(
        (await a.bindings.FIRST.limit({ key: "other" })).success,
        true,
      );
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS n FROM auth.rate_limit_buckets WHERE binding='FIRST'",
          )
        ).rows[0].n,
        4,
      );
    });

    it("rejects policy drift before mutation and arbitrates conflicting concurrent bootstrap", async () => {
      const long = createPgRateLimits(
        runtime,
        [{ binding: "SHARED", limit: 2, period: 60 }],
        (error) => errors.push(error),
      );
      const short = createPgRateLimits(
        runtime,
        [{ binding: "SHARED", limit: 2, period: 10 }],
        (error) => errors.push(error),
      );
      assert.equal(
        (await long.bindings.SHARED.limit({ key: "caller" })).success,
        true,
      );
      await control.query(
        "UPDATE auth.rate_limit_buckets SET bucket_second=bucket_second-20 WHERE binding='SHARED'",
      );
      assert.equal(
        (await short.bindings.SHARED.limit({ key: "caller" })).success,
        false,
      );
      await assert.rejects(short.pruneExpired(), /policy differs/);
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS n FROM auth.rate_limit_buckets",
          )
        ).rows[0].n,
        1,
      );
      assert.equal(
        (await long.bindings.SHARED.limit({ key: "caller" })).success,
        true,
      );
      assert.equal(
        (await long.bindings.SHARED.limit({ key: "caller" })).success,
        false,
      );
      const differentLimit = createPgRateLimits(
        runtime,
        [{ binding: "SHARED", limit: 3, period: 60 }],
        (error) => errors.push(error),
      );
      assert.equal(
        (await differentLimit.bindings.SHARED.limit({ key: "another" }))
          .success,
        false,
      );
      await assert.rejects(
        control.query(
          "UPDATE auth.rate_limit_policies SET period_seconds=10 WHERE binding='SHARED'",
        ),
        /immutable/,
      );
      await assert.rejects(
        control.query(
          "DELETE FROM auth.rate_limit_policies WHERE binding='SHARED'",
        ),
        /immutable/,
      );
      const first = createPgRateLimits(
        runtime,
        [{ binding: "RACE", limit: 1, period: 10 }],
        (error) => errors.push(error),
      );
      const second = createPgRateLimits(
        runtime,
        [{ binding: "RACE", limit: 1, period: 60 }],
        (error) => errors.push(error),
      );
      const outcomes = await Promise.all([
        first.bindings.RACE.limit({ key: "first" }),
        second.bindings.RACE.limit({ key: "second" }),
      ]);
      assert.equal(outcomes.filter((result) => result.success).length, 1);
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS n FROM auth.rate_limit_buckets WHERE binding='RACE'",
          )
        ).rows[0].n,
        1,
      );
      assert.equal(errors.length, 3);
    });

    it("does not hold a global policy lock while an unrelated caller key is blocked", async () => {
      const api = createPgRateLimits(
        runtime,
        [{ binding: "INDEPENDENT", limit: 3, period: 60 }],
        (error) => errors.push(error),
      );
      const locker = new Client({
        connectionString,
        connectionTimeoutMillis: 2000,
        statement_timeout: 5000,
      });
      await locker.connect();
      let pending: Promise<{ success: boolean }> | undefined;
      let settled = false;
      try {
        await locker.query("BEGIN");
        await locker.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))",
          [
            `metagraphed:rate:INDEPENDENT:${Buffer.from("held").toString("hex")}`,
          ],
        );
        pending = api.bindings.INDEPENDENT.limit({ key: "held" }).then(
          (value) => {
            settled = true;
            return value;
          },
        );
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          waiting =
            (
              await control.query(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND wait_event='advisory' AND pid<>pg_backend_pid()",
              )
            ).rows[0].n > 0;
          if (waiting) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(waiting, true);
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            api.bindings.INDEPENDENT.limit({ key: "unrelated" }),
            new Promise<never>((_, reject) => {
              deadline = setTimeout(
                () => reject(new Error("unrelated key was blocked")),
                1000,
              );
            }),
          ]);
          assert.equal(result.success, true);
          assert.equal(settled, false);
        } finally {
          clearTimeout(deadline);
        }
      } finally {
        await locker.query("ROLLBACK");
        if (pending) assert.equal((await pending).success, true);
        await locker.end();
      }
      assert.deepEqual(errors, []);
    });

    it("retains future buckets conservatively and prunes only the bounded expired rows", async () => {
      const api = createPgRateLimits(
        runtime,
        [{ binding: "LIMIT", limit: 1, period: 10 }],
        (error) => errors.push(error),
      );
      await api.bindings.LIMIT.limit({ key: "future" });
      await control.query(
        "UPDATE auth.rate_limit_buckets SET bucket_second=bucket_second+3600,expires_at=expires_at+3600",
      );
      assert.equal(
        (await api.bindings.LIMIT.limit({ key: "future" })).success,
        false,
      );
      for (const key of ["a", "b", "c"])
        await api.bindings.LIMIT.limit({ key });
      await control.query(
        "UPDATE auth.rate_limit_buckets SET bucket_second=bucket_second-120,expires_at=expires_at-120 WHERE key<>$1",
        [Buffer.from("future")],
      );
      assert.equal(await api.pruneExpired(2), 2);
      assert.equal(await api.pruneExpired(2), 1);
      assert.equal(await api.pruneExpired(), 0);
      assert.equal(
        (await api.bindings.LIMIT.limit({ key: "a" })).success,
        true,
      );
    });

    it("denies admission during pool exhaustion and leaves no partial draw", async () => {
      const single = createPgStoreRuntime({
        connectionString,
        maxConnections: 1,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError(error) {
          errors.push(error);
        },
      });
      let entered!: () => void, release!: () => void;
      const held = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = single.transaction(async () => {
        entered();
        await paused;
      });
      try {
        await held;
        const rate = createPgRateLimits(
          single,
          [{ binding: "LIMIT", limit: 1, period: 60 }],
          (error) => errors.push(error),
        );
        assert.equal(
          (await rate.bindings.LIMIT.limit({ key: "actor" })).success,
          false,
        );
        assert.equal(errors.length, 1);
        assert.equal(
          (
            await control.query(
              "SELECT count(*)::int AS n FROM auth.rate_limit_buckets",
            )
          ).rows[0].n,
          0,
        );
      } finally {
        release();
        await pending;
        await single.close();
      }
    });

    it("spends whole units, keeps kinds apart, isolates UTC days and debits only a user", async () => {
      const quota = createPgDailyQuota(runtime);
      assert.equal((await quota.spend({ ...quotaInput, cost: 6 })).used, 6);
      const refused = await quota.spend({ ...quotaInput, cost: 5 });
      assert.equal(refused.allowed, false);
      assert.equal(refused.used, 6);
      assert.deepEqual(
        (
          await control.query(
            "SELECT user_kind, user_id::text AS id, day::text, units_spent::text AS used FROM app.quota_daily",
          )
        ).rows,
        [{ user_kind: "rpc", id: "1", day, used: "6" }],
      );
      assert.equal(await quota.spent("rpc", 1, day), 6);
      assert.equal(
        (await quota.spend({ ...quotaInput, accountKind: "github", cost: 5 }))
          .allowed,
        true,
      );
      assert.equal(
        (
          await quota.spend({
            ...quotaInput,
            cost: 5,
            nowMs: stamp + 86400000,
          })
        ).allowed,
        true,
      );
      await assert.rejects(
        quota.spend({ ...quotaInput, accountId: 999 }),
        /foreign key/,
      );
    });

    it("commits only one concurrent quota debit and rolls back a failed write", async () => {
      const quota = createPgDailyQuota(runtime);
      const results = await Promise.all([
        quota.spend({ ...quotaInput, cost: 6 }),
        quota.spend({ ...quotaInput, cost: 6 }),
      ]);
      assert.equal(results.filter((result) => result.allowed).length, 1);
      assert.equal(
        (
          await control.query(
            "SELECT units_spent::text AS used FROM app.quota_daily",
          )
        ).rows[0].used,
        "6",
      );
      await control.query(
        "CREATE FUNCTION app.reject_quota() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture quota failure'; END $$; CREATE TRIGGER reject_quota BEFORE UPDATE ON app.quota_daily FOR EACH ROW EXECUTE FUNCTION app.reject_quota()",
      );
      try {
        await assert.rejects(quota.spend(quotaInput), /fixture quota failure/);
      } finally {
        await control.query(
          "DROP TRIGGER reject_quota ON app.quota_daily; DROP FUNCTION app.reject_quota()",
        );
      }
      assert.equal(
        (
          await control.query(
            "SELECT units_spent::text AS used FROM app.quota_daily",
          )
        ).rows[0].used,
        "6",
      );
    });

    it("the quota route answers the D1 bytes for every whole-unit spend, and refuses a fraction on the typed counter", async () => {
      const nativeEnv = { DAILY_QUOTA_STORE: createPgDailyQuota(runtime) };
      const cases: { initial: number | null; cost: number; limit: number }[] = [
        { initial: null, cost: 1, limit: 3 },
        { initial: 2, cost: 1, limit: 3 },
        { initial: 3, cost: 1, limit: 3 },
        { initial: null, cost: 4, limit: 3 },
        { initial: 9007199254740990, cost: 1, limit: 9007199254740991 },
      ];
      // Each case's [allowed, used, stored counter] as the retired D1 quota
      // answered it (MET-7472); a refused first spend stores nothing.
      const answers: [boolean, number, string | null][] = [
        [true, 1, "1"],
        [true, 3, "3"],
        [false, 3, "3"],
        [false, 0, null],
        [true, 9007199254740991, "9007199254740991"],
      ];
      for (const [index, entry] of cases.entries()) {
        const accountId = index + 1;
        const [allowed, used, stored] = answers[index]!;
        if (entry.initial !== null) {
          await control.query(
            "INSERT INTO app.quota_daily(user_kind,user_id,day,units_spent,updated_at) VALUES ('rpc',$1,$2::date,$3,now())",
            [accountId, day, entry.initial],
          );
        }
        const body = {
          account_id: accountId,
          account_kind: "rpc",
          cost: entry.cost,
          limit: entry.limit,
        };
        const actual = await quotaRoute(nativeEnv, body);
        assert.equal(actual.status, 200, `case ${index} status`);
        assert.deepEqual(
          await actual.json(),
          {
            allowed,
            used,
            limit: entry.limit,
            remaining: entry.limit - used,
            resetAt: "2026-11-05T00:00:00.000Z",
          },
          `case ${index} response`,
        );
        const actualValue = (
          await control.query(
            "SELECT units_spent::text AS used FROM app.quota_daily WHERE user_kind='rpc' AND user_id=$1",
            [accountId],
          )
        ).rows[0]?.used;
        assert.equal(actualValue ?? null, stored, `case ${index} stored value`);
      }
      const fractional = await quotaRoute(nativeEnv, {
        account_id: 1,
        account_kind: "rpc",
        cost: 0.5,
        limit: 3,
      });
      assert.equal(fractional.status, 400);
    });

    it("normal REST and MCP gates use native counters before data or body processing", async () => {
      const front = frontEnvironment();
      await prime(
        DATA_TIERED_RATE_LIMIT.anonymous.envVar,
        `data:${clientIp}`,
        DATA_TIERED_RATE_LIMIT.anonymous.limit,
      );
      const rest = await handleRequest(
        new Request("https://api.metagraph.sh/api/v1/blocks/8816875", {
          headers: { "cf-connecting-ip": clientIp },
        }),
        front.env,
        {},
      );
      assert.equal(rest.status, 429);
      assert.equal(front.calls.length, 0);
      await prime(
        MCP_TIERED_RATE_LIMIT.anonymous.envVar,
        `mcp:${clientIp}`,
        MCP_TIERED_RATE_LIMIT.anonymous.limit,
      );
      const mcp = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "cf-connecting-ip": clientIp },
          body: "not-json",
        }),
        front.env,
      );
      assert.equal(mcp.status, 429);
      assert.equal(front.calls.length, 0);
    });

    it("admits one anonymous export against the shared native data budget", async () => {
      const front = frontEnvironment();
      const read = (path: string) =>
        handleRequest(
          new Request(`https://api.metagraph.sh${path}?limit=1`, {
            headers: { "cf-connecting-ip": clientIp },
          }),
          front.env,
        );
      const exportPath = "/api/v1/export/chain-events";
      const outcomes = await Promise.all([read(exportPath), read(exportPath)]);
      assert.deepEqual(outcomes.map((res) => res.status).sort(), [200, 429]);
      const admitted = outcomes.find((res) => res.ok)!;
      assert.equal(admitted.headers.get("x-ratelimit-policy"), "60;w=60");
      assert.equal(admitted.headers.has("retry-after"), false);
      // The export leaves room for ordinary reads, but not for a second one.
      assert.equal((await read("/api/v1/chain-events")).status, 200);
      assert.equal((await read(exportPath)).status, 429);
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS units FROM auth.rate_limit_buckets WHERE binding='DATA_RATE_LIMITER'",
          )
        ).rows[0].units,
        41,
      );
      assert.deepEqual(errors, []);
    });

    it("debits the same export weight from a free key's native minute budget", async () => {
      const front = frontEnvironment("free");
      await prime("DATA_RATE_LIMITER_KEYED", "data:free:42", 240);
      const read = () =>
        handleRequest(
          new Request(
            "https://api.metagraph.sh/api/v1/export/chain-events?limit=1",
            { headers: { authorization: `Bearer ${apiKey}` } },
          ),
          front.env,
        );
      const outcomes = await Promise.all([read(), read()]);
      assert.deepEqual(outcomes.map((res) => res.status).sort(), [200, 429]);
      const admitted = outcomes.find((res) => res.ok)!;
      assert.equal(admitted.headers.get("x-ratelimit-policy"), "300;w=60");
      assert.equal(admitted.headers.has("x-ratelimit-remaining"), false);
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS units FROM auth.rate_limit_buckets WHERE binding='DATA_RATE_LIMITER_KEYED'",
          )
        ).rows[0].units,
        300,
      );
      assert.equal(
        front.calls.filter((call) => call.path.endsWith("/quota")).length,
        0,
      );
      assert.deepEqual(errors, []);
    });

    it("debits the export weight from a paid key's minute and daily budgets on a network route", async () => {
      const front = frontEnvironment();
      const response = await handleRequest(
        new Request(
          "https://api.metagraph.sh/api/v1/finney/export/chain-events?limit=1",
          { headers: { authorization: `Bearer ${apiKey}` } },
        ),
        front.env,
      );
      assert.equal(response.status, 200);
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS units FROM auth.rate_limit_buckets WHERE binding='DATA_RATE_LIMITER_PAID'",
          )
        ).rows[0].units,
        60,
      );
      assert.deepEqual(
        front.calls
          .filter((call) => call.path.endsWith("/quota"))
          .map((call) => call.body?.cost),
        [60],
      );
      assert.deepEqual(errors, []);
    });

    it("MCP prices deferred cost once and preserves native cache and blocklist precedence", async () => {
      const front = frontEnvironment(),
        quota = createPgDailyQuota(runtime);
      const ceiling = MCP_TIERED_RATE_LIMIT.tiers!.paid.dailyUnits!;
      await quota.spend({
        accountId: 42,
        accountKind: "rpc",
        cost: ceiling,
        limit: ceiling,
        nowMs: stamp,
      });
      const request = () =>
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: {
            "cf-connecting-ip": clientIp,
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "ask", arguments: { question: "hi" } },
          }),
        });
      const response = await handleMcpRequest(request(), front.env);
      assert.equal(response.status, 429);
      assert.deepEqual(
        front.calls
          .filter((call) => call.path.endsWith("/quota"))
          .map((call) => call.body?.cost),
        [25],
      );
      assert.equal(front.modelCalls(), 0);
      assert.equal(
        (
          await control.query(
            "SELECT units_spent::text AS used FROM app.quota_daily",
          )
        ).rows[0].used,
        String(ceiling),
      );
      await front.kv.put(
        "api-key-blocklist",
        JSON.stringify({
          blocks: [{ accountId: 42, reasonCode: "abuse_manual" }],
        }),
      );
      const prior = (
        await control.query(
          "SELECT sum(requests)::int AS n FROM auth.rate_limit_buckets",
        )
      ).rows[0].n;
      const blocked = await handleMcpRequest(request(), front.env);
      assert.equal(blocked.status, 403);
      assert.equal(
        front.calls.filter((call) => call.path.endsWith("/quota")).length,
        1,
      );
      assert.equal(
        (
          await control.query(
            "SELECT sum(requests)::int AS n FROM auth.rate_limit_buckets",
          )
        ).rows[0].n,
        prior,
      );
      assert.equal((await validateApiKey(front.env, apiKey)).ok, true);
      front.state("revoked");
      assert.equal((await validateApiKey(front.env, apiKey)).ok, false);
      assert.deepEqual(await resolveOAuthAccountTier(front.env, 42), {
        found: true,
        tier: "paid",
      });
      assert.deepEqual(await resolveOAuthAccountTier(front.env, 42), {
        found: true,
        tier: "paid",
      });
      assert.equal(
        front.calls.filter((call) => call.path.includes("accounts/github/tier"))
          .length,
        1,
      );
    });

    it("counter unavailability cannot grant an AI call through REST or the separate MCP limiter", async () => {
      const front = frontEnvironment();
      const single = createPgStoreRuntime({
        connectionString,
        maxConnections: 1,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError(error) {
          errors.push(error);
        },
      });
      let entered!: () => void, release!: () => void;
      const held = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = single.transaction(async () => {
        entered();
        await paused;
      });
      try {
        await held;
        const failed = createPgRateLimits(
          single,
          [{ binding: "AI_RATE_LIMITER", limit: 20, period: 60 }],
          (error) => errors.push(error),
        );
        const env = { ...front.env, ...failed.bindings } as Env;
        const rest = await handleRequest(
          new Request("https://api.metagraph.sh/api/v1/search/semantic?q=x", {
            headers: { "cf-connecting-ip": clientIp },
          }),
          env,
          {},
        );
        assert.equal(rest.status, 429);
        const mcp = await handleMcpRequest(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": clientIp,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "semantic_search", arguments: { q: "x" } },
            }),
          }),
          env,
        );
        assert.match(await mcp.text(), /rate_limited/);
        assert.equal(front.modelCalls(), 0);
        assert.equal(
          front.calls.filter((call) => call.path.endsWith("/quota")).length,
          0,
        );
        assert.equal(errors.length, 2);
      } finally {
        release();
        await pending;
        await single.close();
      }
    });
  },
);
