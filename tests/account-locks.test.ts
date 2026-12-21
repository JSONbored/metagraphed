// The account-locks serving family (#13163): the pure builders, the native
// store seam and the REST handler. The GraphQL and MCP mirrors are exercised
// in tests/graphql.test.ts and tests/mcp-neuron-hotkey-lookup.test.ts; the
// state store behind the seam is proven by tests/state-census-reads.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  accountLockCard,
  buildAccountLocks,
  loadAccountLocks,
} from "../src/account-locks.ts";
import { selectedAccountLocksStore } from "../src/account-locks-store.ts";
import { handleAccountLocks } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

const CAPTURED_MS = 1_763_000_000_000;
const CAPTURED_ISO = new Date(CAPTURED_MS).toISOString();
const COLDKEY = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

function lockRow(overrides: Row = {}): Row {
  return {
    hotkey: "5Hotkey_one",
    netuid: 7,
    kind: "Lock",
    amount: "5000000000",
    maturity_block: 9_000_000,
    captured_at: CAPTURED_MS,
    ...overrides,
  };
}

describe("buildAccountLocks", () => {
  test("null rows and no rows are both the decline: empty, with a NULL count", () => {
    for (const rows of [null, []]) {
      const card = buildAccountLocks(rows, COLDKEY);
      assert.deepEqual(card, {
        schema_version: 1,
        ss58: COLDKEY,
        // Never 0: an empty list is "the lock capture has not run", not a
        // measured lock-free account.
        lock_count: null,
        captured_at: null,
        locks: [],
      });
    }
  });

  test("an empty list beside the census read that made it is a measured zero", () => {
    const card = buildAccountLocks(
      { rows: [], captured_at: String(Date.UTC(2026, 11, 5, 10)) },
      COLDKEY,
    );
    assert.equal(card.lock_count, 0);
    assert.equal(card.captured_at, "2026-12-05T10:00:00.000Z");
    assert.deepEqual(card.locks, []);
    // Before the census's first pass the same empty list stays the decline.
    const before = buildAccountLocks({ rows: [], captured_at: null }, COLDKEY);
    assert.equal(before.lock_count, null);
    assert.equal(before.captured_at, null);
  });

  test("formats rows and stamps the newest capture", () => {
    const card = buildAccountLocks(
      [
        lockRow({ captured_at: CAPTURED_MS + 1000 }),
        lockRow({
          hotkey: "5Hotkey_two",
          kind: "DecayingLock",
          maturity_block: null,
        }),
      ],
      COLDKEY,
    );
    assert.equal(card.lock_count, 2);
    assert.equal(card.captured_at, new Date(CAPTURED_MS + 1000).toISOString());
    assert.deepEqual(card.locks, [
      {
        hotkey: "5Hotkey_one",
        netuid: 7,
        kind: "Lock",
        amount: "5000000000",
        maturity_block: 9_000_000,
        captured_at: new Date(CAPTURED_MS + 1000).toISOString(),
      },
      {
        hotkey: "5Hotkey_two",
        netuid: 7,
        kind: "DecayingLock",
        amount: "5000000000",
        maturity_block: null,
        captured_at: CAPTURED_ISO,
      },
    ]);
  });

  test("store numeric strings cross (netuid::int stays int, bigints as text)", () => {
    const [lock] = buildAccountLocks(
      [
        lockRow({
          netuid: "12",
          maturity_block: String(9_000_000),
          captured_at: String(CAPTURED_MS),
        }),
      ],
      COLDKEY,
    ).locks as Row[];
    assert.deepEqual(lock, {
      hotkey: "5Hotkey_one",
      netuid: 12,
      kind: "Lock",
      amount: "5000000000",
      maturity_block: 9_000_000,
      captured_at: CAPTURED_ISO,
    });
  });

  test("a row missing its key parts or amount is dropped; soft cells degrade", () => {
    const card = buildAccountLocks(
      [
        lockRow({ hotkey: "" }),
        lockRow({ hotkey: 7 }),
        lockRow({ kind: "" }),
        lockRow({ kind: null }),
        lockRow({ netuid: null }),
        lockRow({ netuid: -1 }),
        lockRow({ netuid: "" }),
        lockRow({ amount: null }),
        lockRow({ amount: "01" }),
        lockRow({ amount: 5 }),
        lockRow({
          kind: "OwnerLock",
          maturity_block: -4,
          captured_at: -5,
        }),
        lockRow({ kind: "HotkeyLock", maturity_block: "", captured_at: null }),
        // Beyond ECMAScript's maximum time value: a Date this far out is
        // Invalid even though the number is finite.
        lockRow({
          kind: "DecayingOwnerLock",
          captured_at: 9_000_000_000_000_000,
        }),
      ],
      COLDKEY,
    );
    assert.equal(card.lock_count, 3);
    assert.deepEqual(card.locks, [
      {
        hotkey: "5Hotkey_one",
        netuid: 7,
        kind: "OwnerLock",
        amount: "5000000000",
        maturity_block: null,
        captured_at: null,
      },
      {
        hotkey: "5Hotkey_one",
        netuid: 7,
        kind: "HotkeyLock",
        amount: "5000000000",
        maturity_block: null,
        captured_at: null,
      },
      {
        hotkey: "5Hotkey_one",
        netuid: 7,
        kind: "DecayingOwnerLock",
        amount: "5000000000",
        maturity_block: 9_000_000,
        captured_at: null,
      },
    ]);
    assert.equal(card.captured_at, null);
  });
});

describe("selectedAccountLocksStore / loadAccountLocks", () => {
  test("no key means no store, which loads as the null decline", async () => {
    assert.equal(selectedAccountLocksStore({}), null);
    assert.equal(selectedAccountLocksStore(null), null);
    assert.equal(await loadAccountLocks({}, COLDKEY), null);
  });

  test("a bound store serves its rows", async () => {
    const env = {
      ACCOUNT_LOCKS_STORE: {
        rows: async (coldkey: string) => [lockRow({ hotkey: coldkey })],
      },
    };
    assert.deepEqual(await loadAccountLocks(env, COLDKEY), {
      rows: [lockRow({ hotkey: COLDKEY })],
      captured_at: null,
    });
  });

  test("a store that knows its census read hands the stamp through", async () => {
    const env = {
      ACCOUNT_LOCKS_STORE: {
        rows: async () => [],
        capturedAt: async () => "1796464800000",
      },
    };
    const read = await loadAccountLocks(env, COLDKEY);
    assert.deepEqual(read, { rows: [], captured_at: "1796464800000" });
    assert.equal(buildAccountLocks(read, COLDKEY).lock_count, 0);
  });

  test("a failing store read declines rather than erroring the route", async () => {
    const env = {
      ACCOUNT_LOCKS_STORE: {
        rows: async () => {
          throw new Error("native unavailable");
        },
      },
    };
    assert.equal(await loadAccountLocks(env, COLDKEY), null);
  });

  test("a key with the wrong shape is a configuration error, not a decline", () => {
    assert.throws(
      () => selectedAccountLocksStore({ ACCOUNT_LOCKS_STORE: {} }),
      /Invalid native account locks store/,
    );
  });
});

describe("handleAccountLocks", () => {
  test("rejects an invalid ss58 before touching any store", async () => {
    const res = await handleAccountLocks(
      new Request("https://api.metagraph.sh/api/v1/accounts/nope/locks"),
      {} as unknown as Env,
      "nope",
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as Row;
    assert.equal((body.error as Row).code, "invalid_ss58");
  });

  test("no bound store is the schema-stable decline, marked degraded", async () => {
    const res = await handleAccountLocks(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks`),
      {} as unknown as Env,
      COLDKEY,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.deepEqual(data.locks, []);
    assert.equal(data.lock_count, null);
    assert.equal(data.ss58, COLDKEY);
    assert.equal(
      (body.meta as Row).artifact_path,
      `/metagraph/accounts/${COLDKEY}/locks.json`,
    );
  });

  test("a partial card keeps measured locks and marks the missing lending observation", async () => {
    const res = await handleAccountLocks(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks`),
      {
        ACCOUNT_LOCKS_STORE: { rows: async () => [lockRow()] },
      } as unknown as Env,
      COLDKEY,
    );
    assert.equal(res.headers.get("x-metagraph-degraded"), "tier_unavailable");
    const { data } = (await res.json()) as { data: Row };
    assert.equal(data.lock_count, 1);
    assert.equal(data.lending, null);
  });

  test("each observation can be available independently", async () => {
    const lending = {
      block_number: 9_768_079,
      short_root_collateral: [],
      root_stake_locked_totals: [],
      flow_clocks: [],
    };
    const onlyLending = await accountLockCard(
      { ACCOUNT_LENDING_STORE: { read: async () => lending } },
      COLDKEY,
    );
    assert.deepEqual(onlyLending.lending, lending);
    assert.equal(onlyLending.lending_positions, null);
    assert.equal(onlyLending.lock_count, null);
    const onlyLocks = await accountLockCard(
      {
        ACCOUNT_LOCKS_STORE: { rows: async () => [lockRow()] },
        ACCOUNT_LENDING_STORE: {
          read: async () => {
            throw new Error("unavailable");
          },
        },
      },
      COLDKEY,
    );
    assert.equal(onlyLocks.lending, null);
    assert.equal(onlyLocks.lock_count, 1);
  });

  test("a measured empty position set is independent of collateral and conviction locks", async () => {
    const lending_positions = {
      block_number: 9768000,
      shorts: [],
      longs: [],
      buy_longs: [],
    };
    const response = await handleAccountLocks(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks`),
      {
        ACCOUNT_LENDING_STORE: {
          read: async () => null,
          readCard: async () => ({ lending: null, lending_positions }),
        },
      } as unknown as Env,
      COLDKEY,
    );
    assert.equal(
      response.headers.get("x-metagraph-degraded"),
      "tier_unavailable",
    );
    const { data } = (await response.json()) as { data: Row };
    assert.deepEqual(data.lending_positions, lending_positions);
    assert.equal(data.lending, null);
    assert.equal(data.lock_count, null);
  });

  test("a bound store serves the locks", async () => {
    const lending = {
      block_number: 9_768_079,
      short_root_collateral: [
        { hotkey: COLDKEY, netuid: 7, locked_rao: "9007199254740993" },
      ],
      root_stake_locked_totals: [
        { hotkey: COLDKEY, locked_rao: "9007199254740993" },
      ],
      flow_clocks: [
        {
          netuid: 7,
          short_opened_u64f64_bits: "18446744073709551617",
          long_opened_u64f64_bits: null,
        },
      ],
    };
    const lending_positions = {
      block_number: 9_768_079,
      shorts: [
        {
          netuid: 7,
          opened_at_block: 9_767_990,
          charge_by_block: 9_768_990,
          funding: "lift",
          owed_alpha_rao: "1000",
          proceeds_tao_rao: "300",
          collateral_tao_rao: "9007199254740993",
          lifted_tao_rao: "301",
          interest_base_tao_rao: null,
        },
      ],
      longs: [],
      buy_longs: [
        {
          netuid: 21,
          hotkey: COLDKEY,
          lifted_tao_rao: "700",
          lifted_alpha_rao: "401",
          collateral_alpha_rao: "800",
          opened_at_block: 9_767_990,
          charge_by_block: 9_768_990,
        },
      ],
    };
    const env = {
      ACCOUNT_LENDING_STORE: {
        read: async () => lending,
        readCard: async () => ({ lending, lending_positions }),
      },
      ACCOUNT_LOCKS_STORE: {
        rows: async () => [lockRow(), lockRow({ kind: "OwnerLock" })],
      },
    };
    const res = await handleAccountLocks(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks`),
      env as unknown as Env,
      COLDKEY,
    );
    assert.equal(res.headers.has("x-metagraph-degraded"), false);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.deepEqual(data.lending_positions, lending_positions);
    assert.deepEqual(data.lending, lending);
    assert.equal(data.lock_count, 2);
    assert.equal(data.captured_at, CAPTURED_ISO);
    assert.equal((data.locks as Row[])[1].kind, "OwnerLock");
  });
});

describe("the /accounts/{ss58}/locks route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("dispatches to the handler (decline body on an unbound store)", async () => {
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks`),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).lock_count, null);
  });

  test("testnet has no variant (state.stake_locks has no network column)", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/testnet/accounts/${COLDKEY}/locks`,
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the card takes none", async () => {
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/accounts/${COLDKEY}/locks?window=7d`,
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});
