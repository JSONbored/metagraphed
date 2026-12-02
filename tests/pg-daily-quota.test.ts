import assert from "node:assert/strict";
import { test } from "vitest";
import { createPgDailyQuota } from "../src/pg-daily-quota.ts";
import { selectedDailyQuotaStore } from "../src/daily-quota-store.ts";
import type { PgKvRuntime } from "../src/pg-kv.ts";
import worker from "../workers/data-api.ts";

/** A quota_daily row in memory, spent the way the guarded upsert spends it. */
function fixture(initial: number | null = null) {
  let stored = initial;
  let transactions = 0;
  const statements: { text: string; values: unknown[] }[] = [];
  const runtime: Pick<PgKvRuntime, "transaction"> = {
    async transaction(callback) {
      transactions += 1;
      return callback({
        async query<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          return [] as Row[];
        },
        async first<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          if (text.startsWith("INSERT")) {
            const cost = values[3] as number;
            const limit = values[5] as number;
            const next = (stored ?? 0) + cost;
            if (stored !== null && next > limit) return null;
            stored = next;
            return { units_spent: String(next) } as Row;
          }
          return (
            stored === null ? null : { units_spent: String(stored) }
          ) as Row | null;
        },
        async run() {
          return { changes: 0 };
        },
      });
    },
  };
  return {
    store: createPgDailyQuota(runtime),
    statements,
    value: () => stored,
    transactions: () => transactions,
  };
}
const input = {
  accountKind: "rpc" as const,
  accountId: 1,
  cost: 1,
  limit: 10,
  nowMs: Date.UTC(2026, 10, 4, 12),
};

test("a spend lands while the day's total stays within the limit, and a refused one costs nothing", async () => {
  const f = fixture();
  assert.deepEqual(await f.store.spend(input), {
    allowed: true,
    used: 1,
    limit: 10,
    remaining: 9,
    resetAt: "2026-11-05T00:00:00.000Z",
  });
  assert.equal((await f.store.spend({ ...input, cost: 9 })).used, 10);
  const refused = await f.store.spend({ ...input, cost: 1 });
  assert.equal(refused.allowed, false);
  assert.equal(refused.used, 10);
  assert.equal(f.value(), 10);
  // The row's own lock, and the guarded upsert on the user's UTC day.
  const [bounds, lock, upsert] = f.statements;
  assert.match(bounds!.text, /lock_timeout/);
  assert.deepEqual(lock!.values, [
    JSON.stringify(["metagraphed:daily-quota", "rpc", "1", "2026-11-04"]),
  ]);
  assert.match(
    upsert!.text,
    /^INSERT INTO app\.quota_daily \(user_kind, user_id, day, units_spent, updated_at\) VALUES \(\?, \?, \?::date, \?, \?\) ON CONFLICT \(user_kind, user_id, day\) DO UPDATE SET units_spent = quota_daily\.units_spent \+ EXCLUDED\.units_spent, updated_at = EXCLUDED\.updated_at WHERE quota_daily\.units_spent \+ EXCLUDED\.units_spent <= \?/,
  );
  assert.deepEqual(upsert!.values, [
    "rpc",
    1,
    "2026-11-04",
    1,
    new Date(input.nowMs),
    10,
  ]);
});

test("a refused spend whose balance the store does not answer fails, never reads as zero", async () => {
  const statements: string[] = [];
  const store = createPgDailyQuota({
    async transaction(callback) {
      return callback({
        async query<Row>() {
          return [] as Row[];
        },
        async first<Row>(text: string) {
          statements.push(text);
          return null as Row | null;
        },
        async run() {
          return { changes: 0 };
        },
      });
    },
  });
  await assert.rejects(
    store.spend({ ...input, cost: 2, limit: 3 }),
    /answered neither a spend nor a balance/,
  );
  assert.equal(statements.length, 2);
});

test("quota refuses inputs it cannot hold and avoids storage for an oversized first cost", async () => {
  const f = fixture();
  assert.equal((await f.store.spend({ ...input, cost: 11 })).allowed, false);
  assert.equal(f.transactions(), 0);
  for (const value of [
    { accountId: 0 },
    { accountId: 0.1 },
    { accountId: Infinity },
    { accountKind: "unknown" },
    { cost: -1 },
    { cost: 0.5 },
    { cost: Infinity },
    { limit: 0 },
    { limit: 0.5 },
    { limit: Infinity },
  ]) {
    await assert.rejects(
      f.store.spend({ ...input, ...value } as typeof input),
      /Invalid daily quota input/,
    );
  }
  await assert.rejects(f.store.spend({ ...input, nowMs: NaN }));
  for (const absent of [null, undefined, false, "invalid", {}])
    assert.equal(selectedDailyQuotaStore(absent), null);
  for (const value of [null, {}, { spend: true }])
    assert.throws(
      () => selectedDailyQuotaStore({ DAILY_QUOTA_STORE: value }),
      /incomplete/,
    );
  assert.equal(
    selectedDailyQuotaStore({ DAILY_QUOTA_STORE: f.store }),
    f.store,
  );
});

test("the units spent on a day are read by kind, id and day, and none is zero", async () => {
  const f = fixture(7);
  assert.equal(await f.store.spent("github", 3, "2026-11-04"), 7);
  assert.deepEqual(f.statements[0], {
    text:
      "SELECT units_spent::text AS units_spent FROM app.quota_daily " +
      "WHERE user_kind = ? AND user_id = ? AND day = ?::date",
    values: ["github", 3, "2026-11-04"],
  });
  assert.equal(await fixture().store.spent("rpc", 3, "2026-11-04"), 0);
});

test("the internal quota route spends on the native store in whole units, and retains its error response", async () => {
  const f = fixture();
  const token = "fixture-internal";
  const request = (body: object) =>
    new Request("https://data.example.com/api/v1/internal/keys/quota", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key-lookup-token": token,
      },
      body: JSON.stringify(body),
    });
  const env = {
    API_KEY_LOOKUP_INTERNAL_TOKEN: token,
    DAILY_QUOTA_STORE: f.store,
  } as unknown as DataApiEnv;
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const body = { account_id: 1, account_kind: "github", cost: 2, limit: 3 };
  const response = await worker.fetch(request(body), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { used: number }).used, 2);
  // A cost or ceiling that is not a whole number of units is refused before
  // the store is asked.
  for (const fractional of [{ cost: 0.1 }, { limit: 2.5 }]) {
    const refused = await worker.fetch(
      request({ ...body, ...fractional }),
      env,
      ctx,
    );
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), {
      error: "provide account_id, cost and limit as whole numbers",
    });
  }
  const wide = await worker.fetch(
    request({ ...body, account_id: 2 ** 60 }),
    env,
    ctx,
  );
  assert.equal(wide.status, 400);
  const failed = await worker.fetch(
    request(body),
    {
      ...env,
      DAILY_QUOTA_STORE: {
        spend: async () => {
          throw new Error("fixture database failure");
        },
      },
    } as unknown as DataApiEnv,
    ctx,
  );
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "write failed" });
});
