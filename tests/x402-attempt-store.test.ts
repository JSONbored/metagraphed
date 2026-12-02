// The x402 payment-attempt journal's PostgreSQL store
// (src/x402-attempt-store-pg.ts): the statements it sends, what it makes of
// what the table answers, and the binding the router selects. The real engine
// is held in tests/x402-attempts.pg18.ts.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";
import type { PgTransaction } from "../src/pg-pool.ts";
import { createPgX402AttemptStore } from "../src/x402-attempt-store-pg.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import {
  X402_STORE_READY_TTL_MS,
  X402_STORE_UNREADY_TTL_MS,
  selectedX402AttemptStore,
  x402AttemptStoreReady,
  type X402AttemptStore,
} from "../src/x402-attempt-store.ts";
import { createX402Fixture } from "./x402-fixtures.ts";

const KEY = "a".repeat(64);
const PRINT = "b".repeat(64);
const input = {
  identityKey: KEY,
  requestFingerprint: PRINT,
  facilitatorUrl: "https://facilitator.payai.network",
  envelope: '{"x402Version":2}',
  payer: "0xpayer",
};
const row = (over: Record<string, unknown> = {}) => ({
  identity_key: KEY,
  request_fingerprint: PRINT,
  facilitator_url: input.facilitatorUrl,
  envelope: input.envelope,
  payer: input.payer,
  state: "pending",
  receipt: null,
  ...over,
});

/** A store whose transaction answers each statement from `answer`. */
function scripted(answer: (text: string) => unknown) {
  const statements: { text: string; values: unknown[] }[] = [];
  const tx = {
    first: async (text: string, values: unknown[] = []) => {
      statements.push({ text, values });
      return answer(text);
    },
  } as unknown as PgTransaction;
  return {
    statements,
    store: createPgX402AttemptStore({
      transaction: (callback) => callback(tx),
    }),
  };
}

describe("the PostgreSQL payment-attempt journal", () => {
  test("binds a verified payment once, before settlement, and reads it back", async () => {
    const fixture = createX402Fixture();
    const bound = await fixture.store.bind(input);
    assert.deepEqual(bound, { ...input, state: "pending", receipt: null });
    assert.match(
      fixture.statements[0]!.text,
      /^INSERT INTO app\.x402_payment_attempts /,
    );
    assert.match(
      fixture.statements[0]!.text,
      /ON CONFLICT \(identity_key\) DO NOTHING/,
    );
    assert.deepEqual(fixture.statements[0]!.values, [
      KEY,
      PRINT,
      input.facilitatorUrl,
      input.envelope,
      input.payer,
    ]);
    assert.deepEqual(await fixture.store.get(KEY), bound);
    assert.equal(await fixture.store.get("c".repeat(64)), null);
  });

  test("a second bind of the same payment answers the first binding, not its own", async () => {
    const fixture = createX402Fixture();
    await fixture.store.bind(input);
    const second = await fixture.store.bind({
      ...input,
      requestFingerprint: "d".repeat(64),
      envelope: "{}",
    });
    assert.equal(second.requestFingerprint, PRINT);
    assert.equal(second.envelope, input.envelope);
    assert.match(fixture.statements.at(-1)!.text, /^SELECT /);
  });

  test("consume claims a pending attempt once, for its own request, and drops the envelope", async () => {
    const fixture = createX402Fixture();
    await fixture.store.bind(input);
    assert.equal(await fixture.store.consume(KEY, "d".repeat(64), "r"), false);
    assert.equal(await fixture.store.consume(KEY, PRINT, "receipt"), true);
    assert.equal(await fixture.store.consume(KEY, PRINT, "again"), false);
    assert.deepEqual(await fixture.store.get(KEY), {
      ...input,
      envelope: null,
      state: "consumed",
      receipt: "receipt",
    });
    const update = fixture.statements.find((s) => s.text.startsWith("UPDATE"))!;
    assert.match(update.text, /state = 'pending'/);
    assert.match(update.text, /envelope = NULL/);
    assert.deepEqual(update.values, ["r", KEY, "d".repeat(64)]);
  });

  test("a database failure is thrown to the caller, never answered as an attempt", async () => {
    const fixture = createX402Fixture();
    fixture.fail(new Error("pool at capacity"));
    await assert.rejects(fixture.store.get(KEY), /pool at capacity/);
    await assert.rejects(fixture.store.bind(input), /pool at capacity/);
    await assert.rejects(
      fixture.store.consume(KEY, PRINT, "r"),
      /pool at capacity/,
    );
  });

  test("a bind the table neither inserted nor holds is an error", async () => {
    const { store } = scripted(() => null);
    await assert.rejects(store.bind(input), /not acknowledged/);
  });

  test("a row that is not one of the table's two states is an error", async () => {
    for (const over of [
      { state: "settled" },
      { identity_key: null },
      { request_fingerprint: 1 },
      { facilitator_url: undefined },
      { payer: null },
    ]) {
      const { store } = scripted(() => row(over));
      await assert.rejects(store.get(KEY), /unreadable attempt/);
    }
  });

  test("a consumed row reads back with its receipt and no envelope", async () => {
    const { store } = scripted(() =>
      row({ state: "consumed", envelope: null, receipt: "saved" }),
    );
    assert.deepEqual(await store.get(KEY), {
      ...input,
      envelope: null,
      state: "consumed",
      receipt: "saved",
    });
  });
});

describe("the bound journal", () => {
  test("is the X402_ATTEMPT_STORE binding, or null when absent or incomplete", () => {
    const { store } = createX402Fixture();
    assert.equal(
      selectedX402AttemptStore({ X402_ATTEMPT_STORE: store }),
      store,
    );
    for (const env of [
      undefined,
      null,
      "env",
      {},
      { X402_ATTEMPT_STORE: null },
      { X402_ATTEMPT_STORE: "store" },
      { X402_ATTEMPT_STORE: { ...store, consume: undefined } },
    ])
      assert.equal(selectedX402AttemptStore(env), null, JSON.stringify(env));
  });
});

describe("the journal readiness probe", () => {
  beforeEach(() => resetModuleState());

  /** A store whose reads are counted and answer by `result`. */
  function probed(result: () => Promise<null>) {
    let reads = 0;
    const store = {
      get: () => {
        reads++;
        return result();
      },
    } as unknown as X402AttemptStore;
    return { store, reads: () => reads };
  }

  test("no bound journal is never ready and reads nothing", async () => {
    assert.equal(await x402AttemptStoreReady(null), false);
  });

  test("concurrent and repeated callers share one read until the ready TTL lapses", async () => {
    let clock = 1_000;
    const now = () => clock;
    const { store, reads } = probed(async () => null);
    const first = await Promise.all(
      Array.from({ length: 5 }, () => x402AttemptStoreReady(store, now)),
    );
    assert.deepEqual(first, [true, true, true, true, true]);
    clock += X402_STORE_READY_TTL_MS - 1;
    assert.equal(await x402AttemptStoreReady(store, now), true);
    assert.equal(reads(), 1);
    clock += 1;
    assert.equal(await x402AttemptStoreReady(store, now), true);
    assert.equal(reads(), 2);
  });

  test("a failed read is unready for the shorter TTL, then probed again", async () => {
    let clock = 0;
    const now = () => clock;
    let healthy = false;
    const { store, reads } = probed(async () => {
      if (!healthy)
        throw new Error('relation "app.x402_payment_attempts" does not exist');
      return null;
    });
    assert.equal(await x402AttemptStoreReady(store, now), false);
    clock += X402_STORE_UNREADY_TTL_MS - 1;
    healthy = true;
    assert.equal(await x402AttemptStoreReady(store, now), false);
    assert.equal(reads(), 1);
    clock += 1;
    assert.equal(await x402AttemptStoreReady(store, now), true);
    assert.equal(reads(), 2);
  });

  test("a read that throws synchronously is unready, not an exception", async () => {
    const store = {
      get: () => {
        throw new Error("pool closed");
      },
    } as unknown as X402AttemptStore;
    assert.equal(await x402AttemptStoreReady(store), false);
  });

  test("each journal is probed on its own, and a module reset forgets them", async () => {
    const a = probed(async () => null);
    const b = probed(async () => null);
    assert.equal(await x402AttemptStoreReady(a.store), true);
    assert.equal(await x402AttemptStoreReady(b.store), true);
    assert.equal(await x402AttemptStoreReady(a.store), true);
    assert.deepEqual([a.reads(), b.reads()], [1, 1]);
    resetModuleState();
    assert.equal(await x402AttemptStoreReady(a.store), true);
    assert.equal(a.reads(), 2);
  });
});
