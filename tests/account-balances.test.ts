// GET /api/v1/accounts/balances, MCP get_account_balances and GraphQL
// account_balances: several accounts' balances at one block.
//
// The point of the read is the one block. Asking the single-account route
// once per account can straddle a pass, so these tests pin that every balance
// comes from one store call, that the block and its time are that call's, and
// that an answer with no pass claims neither.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  ACCOUNT_BALANCES_FIELD_SOURCES,
  loadAccountBalances,
  parseBalanceAccounts,
} from "../src/account-balance.ts";
import { ACCOUNT_BALANCES_MAX } from "../src/route-limits.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import { AccountBalancesArtifactSchema } from "../schemas-src/routes/account-balances.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { mockEnv, parseJsonBody, type Row } from "./row-type.ts";

const account = (byte: number) =>
  encodeAccountId32(new Uint8Array(32).fill(byte)) as string;
const accounts = (count: number) =>
  Array.from({ length: count }, (_, index) => account(index + 1));
const A = account(1);
const B = account(2);
const C = account(3);
const RAO = 1_000_000_000n;
const OBSERVED_MS = Date.UTC(2026, 11, 24, 6, 0, 0);
const OBSERVED_AT = "2026-12-24T06:00:00.000Z";

type Amounts = {
  free: string | null;
  reserved: string | null;
  frozen: string | null;
};
const held = (free: bigint, reserved = 0n, frozen = 0n): Amounts => ({
  free: String(free),
  reserved: String(reserved),
  frozen: String(frozen),
});
const absent: Amounts = { free: null, reserved: null, frozen: null };

/** A balance store answering the bulk read with `balances`, and recording
 * what it was asked. */
function storeEnv(
  balances: Amounts[] | null,
  over: Row = {},
  calls: string[][] = [],
) {
  return mockEnv({
    BALANCE_STORE: {
      current: async () => {
        throw new Error("the bulk read must not ask account by account");
      },
      currentMany: async (accounts: string[]) => {
        calls.push([...accounts]);
        return balances === null
          ? null
          : {
              observed_block: "9800000",
              observed_ms: String(OBSERVED_MS),
              balances,
              ...over,
            };
      },
    },
  });
}

const nulls = (ss58: string) => ({
  ss58,
  balance_tao: null,
  free_tao: null,
  reserved_tao: null,
  frozen_tao: null,
});

describe("parseBalanceAccounts", () => {
  test("takes the route's comma-joined text and the list alike", () => {
    assert.deepEqual(parseBalanceAccounts(`${A},${B}`), [A, B]);
    assert.deepEqual(parseBalanceAccounts([A, B]), [A, B]);
  });

  test("answers a repeat once, in its first position", () => {
    assert.deepEqual(parseBalanceAccounts([B, A, B, A]), [B, A]);
  });

  test("refuses anything but 1 to the cap of valid addresses", () => {
    const bad = `${A.slice(0, -1)}${A.endsWith("a") ? "b" : "a"}`;
    for (const asked of [
      undefined,
      null,
      7,
      "",
      [],
      [A, 7],
      [A, bad],
      `${A},`,
      accounts(ACCOUNT_BALANCES_MAX + 1),
    ])
      assert.equal(parseBalanceAccounts(asked), null);
    assert.equal(
      parseBalanceAccounts(accounts(ACCOUNT_BALANCES_MAX))?.length,
      ACCOUNT_BALANCES_MAX,
    );
  });
});

describe("loadAccountBalances", () => {
  test("reads every account in one call, at that call's block and time", async () => {
    const calls: string[][] = [];
    const data = await loadAccountBalances(
      storeEnv([held(5n * RAO, RAO, 2n), absent, held(1n)], {}, calls),
      [A, B, C],
    );
    assert.deepEqual(calls, [[A, B, C]]);
    assert.deepEqual(data, {
      schema_version: 1,
      account_count: 3,
      queried_at: OBSERVED_AT,
      queried_at_block: 9_800_000,
      balances: [
        {
          ss58: A,
          balance_tao: 6,
          free_tao: 5,
          reserved_tao: 1,
          frozen_tao: 0.000000002,
        },
        // No row: the chain holds no System.Account entry, a measured zero.
        {
          ss58: B,
          balance_tao: 0,
          free_tao: 0,
          reserved_tao: 0,
          frozen_tao: 0,
        },
        {
          ss58: C,
          balance_tao: 0.000000001,
          free_tao: 0.000000001,
          reserved_tao: 0,
          frozen_tao: 0,
        },
      ],
      field_sources: ACCOUNT_BALANCES_FIELD_SOURCES,
    });
    AccountBalancesArtifactSchema.parse(data);
  });

  test("no pass, no store and a failed read claim no amount, block or time", async () => {
    const failing = mockEnv({
      BALANCE_STORE: {
        current: async () => null,
        currentMany: async () => {
          throw new Error("down");
        },
      },
    });
    const logged: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      for (const env of [storeEnv(null), mockEnv({}), failing]) {
        const data = await loadAccountBalances(env, [A, B]);
        assert.equal(data.queried_at, null);
        assert.equal(data.queried_at_block, null);
        assert.deepEqual(data.balances, [nulls(A), nulls(B)]);
        AccountBalancesArtifactSchema.parse(data);
      }
    } finally {
      console.error = error;
    }
    assert.equal(logged.length, 1);
  });

  test("an observation with no readable time is no pass", async () => {
    for (const observed_ms of ["0", "soon"]) {
      const data = await loadAccountBalances(
        storeEnv([held(RAO)], { observed_ms }),
        [A],
      );
      assert.equal(data.queried_at, null);
      assert.equal(data.queried_at_block, null);
      assert.deepEqual(data.balances, [nulls(A)]);
    }
  });

  test("a pass whose block cannot be read still answers, with no block claimed", async () => {
    const data = await loadAccountBalances(
      storeEnv([held(RAO)], { observed_block: "latest" }),
      [A],
    );
    assert.equal(data.queried_at, OBSERVED_AT);
    assert.equal(data.queried_at_block, null);
    assert.equal(data.balances[0].balance_tao, 1);
  });

  test("an account the store did not answer, or answered unreadably, is null", async () => {
    const data = await loadAccountBalances(
      storeEnv([held(RAO), { free: "1", reserved: "x", frozen: "0" }]),
      [A, B, C],
    );
    assert.equal(data.queried_at_block, 9_800_000);
    assert.deepEqual(data.balances.slice(1), [nulls(B), nulls(C)]);
    assert.equal(data.balances[0].balance_tao, 1);
  });
});

describe("the three surfaces answer one read", () => {
  const balances = [held(5n * RAO, RAO), absent];
  const expected = [
    {
      ss58: A,
      balance_tao: 6,
      free_tao: 5,
      reserved_tao: 1,
      frozen_tao: 0,
    },
    { ss58: B, balance_tao: 0, free_tao: 0, reserved_tao: 0, frozen_tao: 0 },
  ];
  const get = (path: string, env: Env) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env,
      {} as unknown as ExecutionContext,
    );

  test("REST answers the list at one block", async () => {
    const calls: string[][] = [];
    const res = await get(
      `/api/v1/accounts/balances?accounts=${A},${B},${A}`,
      storeEnv(balances, {}, calls),
    );
    assert.equal(res.status, 200);
    const { data } = await parseJsonBody(
      res,
      successEnvelopeSchema(AccountBalancesArtifactSchema),
    );
    assert.deepEqual(calls, [[A, B]]);
    assert.equal(data.account_count, 2);
    assert.equal(data.queried_at_block, 9_800_000);
    assert.equal(data.queried_at, OBSERVED_AT);
    assert.deepEqual(data.balances, expected);
  });

  test("REST refuses a missing, invalid or oversized list by name", async () => {
    const many = accounts(ACCOUNT_BALANCES_MAX + 1).join(",");
    for (const query of [
      "",
      "?accounts=",
      "?accounts=nope",
      `?accounts=${many}`,
    ]) {
      const res = await get(`/api/v1/accounts/balances${query}`, storeEnv([]));
      assert.equal(res.status, 400, query);
      const body = (await res.json()) as Row;
      assert.equal(body.ok, false);
    }
  });

  test("REST spends the client's data budget, and only on a well-formed list", async () => {
    const limiter = (success: boolean, keys: string[]) => ({
      DATA_RATE_LIMITER: {
        limit({ key }: { key: string }) {
          keys.push(key);
          return Promise.resolve({ success });
        },
      },
    });
    const ask = async (query: string, success: boolean, keys: string[]) => {
      const calls: string[][] = [];
      const env = {
        ...storeEnv(balances, {}, calls),
        ...limiter(success, keys),
      };
      const res = await get(`/api/v1/accounts/balances${query}`, env as Env);
      return { res, calls };
    };
    const refusedKeys: string[] = [];
    const refused = await ask(`?accounts=${A},${B}`, false, refusedKeys);
    assert.equal(refused.res.status, 429);
    const refusal = (await refused.res.json()) as Row;
    assert.equal((refusal.error as Row).code, "data_rate_limited");
    // Refused before the store is read.
    assert.deepEqual(refused.calls, []);
    assert.ok(refusedKeys.length > 0);

    const admittedKeys: string[] = [];
    const admitted = await ask(`?accounts=${A},${B}`, true, admittedKeys);
    assert.equal(admitted.res.status, 200);
    assert.deepEqual(admitted.calls, [[A, B]]);
    assert.ok(admittedKeys.length > 0);

    // A malformed list is a 400 that spends nothing.
    const badKeys: string[] = [];
    const bad = await ask("?accounts=nope", false, badKeys);
    assert.equal(bad.res.status, 400);
    assert.deepEqual(badKeys, []);
  });

  test("GraphQL answers the same balances and refuses a bad list", async () => {
    const ask = async (query: string) =>
      (await (
        await handleGraphQLRequest(
          new Request("https://api.metagraph.sh/api/v1/graphql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query }),
          }),
          storeEnv(balances),
        )
      ).json()) as Row;
    const fields =
      "account_count queried_at queried_at_block balances { ss58 balance_tao free_tao reserved_tao frozen_tao }";
    const good = await ask(
      `{ account_balances(accounts: ["${A}", "${B}"]) { ${fields} } }`,
    );
    assert.equal(good.errors, undefined);
    assert.deepEqual((good.data as Row).account_balances, {
      account_count: 2,
      queried_at: OBSERVED_AT,
      queried_at_block: 9_800_000,
      balances: expected,
    });
    const bad = await ask(
      `{ account_balances(accounts: ["nope"]) { account_count } }`,
    );
    assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0);
    // An address of the right shape and a wrong checksum passes the argument's
    // pattern, so the resolver refuses it.
    const forged = A.slice(0, -1) + (A.endsWith("a") ? "b" : "a");
    const unchecked = await ask(
      `{ account_balances(accounts: ["${forged}"]) { account_count } }`,
    );
    assert.match(
      String((unchecked.errors as Row[])[0]?.message),
      /valid SS58 account addresses/,
    );
  });

  test("GraphQL spends the client's data budget before the store is read", async () => {
    const ask = async (success: boolean) => {
      const keys: string[] = [];
      const calls: string[][] = [];
      const env = {
        ...storeEnv(balances, {}, calls),
        DATA_RATE_LIMITER: {
          limit({ key }: { key: string }) {
            keys.push(key);
            return Promise.resolve({ success });
          },
        },
      };
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ account_balances(accounts: ["${A}", "${B}"]) { account_count } }`,
          }),
        }),
        env as Env,
      );
      return { res, keys, calls };
    };
    const refused = await ask(false);
    assert.equal(refused.res.status, 429);
    assert.equal(
      refused.res.headers.get("x-metagraph-error-code"),
      "graphql_rate_limited",
    );
    assert.deepEqual(refused.calls, []);
    assert.ok(refused.keys.length > 0);

    const admitted = await ask(true);
    assert.equal(admitted.res.status, 200);
    assert.deepEqual(admitted.calls, [[A, B]]);
    assert.ok(admitted.keys.length > 0);
  });

  test("the MCP tool answers the same balances and refuses a bad list", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_account_balances");
    assert.ok(tool, "get_account_balances is not registered");
    const data = (await tool.handler(
      { accounts: [A, B] } as never,
      { env: storeEnv(balances) } as never,
    )) as Row;
    assert.equal(data.queried_at_block, 9_800_000);
    assert.deepEqual(data.balances, expected);
    await assert.rejects(
      tool.handler(
        { accounts: [] } as never,
        { env: storeEnv(balances) } as never,
      ) as Promise<unknown>,
      /accounts must be a non-empty array/,
    );
    assert.match(tool.description, /same block/);
  });
});
