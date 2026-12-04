// The gamma ledger's REST routes, GraphQL fields and MCP tools: one builder
// behind all three (src/gamma-ledger.ts), so each serves the same decline and
// the same rows.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  handleAccountGamma,
  handleGammaSpends,
} from "../workers/request-handlers/entities.ts";
import { handleRequest, isMainnetOnlyApiPath } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type { Row } from "./row-type.ts";

const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const SERVICE = encodeAccountId32(new Uint8Array(32).fill(0x55))!;
const OBSERVED = { block: 102, observed_at_ms: 1_796_000_000_000 };
const SPEND = {
  netuid: 3,
  service: SERVICE,
  hotkey: SS58,
  amount: "6",
  since_block: "102",
};

const ledgerEnv = () =>
  ({
    GAMMA_LEDGER_STORE: {
      spends: async () => ({
        observation: OBSERVED,
        rows: [SPEND],
        count: 1,
        total: "6",
      }),
      account: async () => ({
        deposits: OBSERVED,
        spends: OBSERVED,
        depositRows: [],
        spendRows: [{ ...SPEND, made: true, received: false }],
      }),
      balanceHistory: async () => null,
      depositHistory: async () => null,
    },
  }) as unknown as Env;

async function json(response: Response): Promise<Row> {
  return (await response.json()) as Row;
}

describe("the gamma ledger REST routes", () => {
  test("no store is the decline, marked degraded; a store serves its rows", async () => {
    const spends = await handleGammaSpends(
      new Request("https://api.metagraph.sh/api/v1/gamma/spends"),
      {} as unknown as Env,
    );
    assert.equal(spends.status, 200);
    assert.ok(spends.headers.has("x-metagraph-degraded"));
    const declined = await json(spends);
    assert.equal((declined.data as Row).spend_count, null);
    assert.equal(
      (declined.meta as Row).artifact_path,
      "/metagraph/gamma/spends.json",
    );
    const served = await json(
      await handleGammaSpends(
        new Request("https://api.metagraph.sh/api/v1/gamma/spends"),
        ledgerEnv(),
      ),
    );
    assert.equal((served.data as Row).total_amount, "6");
    assert.equal(((served.data as Row).spends as Row[])[0].since_block, 102);
  });

  test("an account route validates the address, then serves its gamma", async () => {
    const invalid = await handleAccountGamma(
      new Request("https://api.metagraph.sh/api/v1/accounts/nope/gamma"),
      {} as unknown as Env,
      "nope",
    );
    assert.equal(invalid.status, 400);
    assert.equal(((await json(invalid)).error as Row).code, "invalid_ss58");
    const declined = await handleAccountGamma(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${SS58}/gamma`),
      {} as unknown as Env,
      SS58,
    );
    assert.ok(declined.headers.has("x-metagraph-degraded"));
    assert.equal(((await json(declined)).data as Row).spent, null);
    const served = await json(
      await handleAccountGamma(
        new Request(`https://api.metagraph.sh/api/v1/accounts/${SS58}/gamma`),
        ledgerEnv(),
        SS58,
      ),
    );
    assert.equal((served.data as Row).spent, "6");
    assert.equal(
      (served.meta as Row).artifact_path,
      `/metagraph/accounts/${SS58}/gamma.json`,
    );
  });

  test("the api dispatches both paths, which carry no network dimension", async () => {
    const spends = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/gamma/spends"),
      ledgerEnv(),
      {},
    );
    assert.equal(((await json(spends)).data as Row).spend_count, 1);
    const account = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${SS58}/gamma`),
      ledgerEnv(),
      {},
    );
    assert.equal(((await json(account)).data as Row).ss58, SS58);
    assert.equal(isMainnetOnlyApiPath("/api/v1/gamma/spends"), true);
    assert.equal(isMainnetOnlyApiPath(`/api/v1/accounts/${SS58}/gamma`), true);
  });
});

describe("the gamma ledger GraphQL fields", () => {
  const gql = async (query: string, env: Env = {} as unknown as Env) => {
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }),
      }),
      env,
    );
    return json(response);
  };

  test("gamma_spends and account_gamma resolve through the same builders", async () => {
    const declined = await gql(
      "{ gamma_spends { spend_count spends { amount } } }",
    );
    assert.deepEqual((declined.data as Row).gamma_spends, {
      spend_count: null,
      spends: [],
    });
    const served = await gql(
      `{ gamma_spends { total_amount spends { service since_block } }
         account_gamma(ss58: "${SS58}") { spent received spends { is_spender } } }`,
      ledgerEnv(),
    );
    assert.equal(served.errors, undefined);
    assert.deepEqual((served.data as Row).gamma_spends, {
      total_amount: "6",
      spends: [{ service: SERVICE, since_block: 102 }],
    });
    assert.deepEqual((served.data as Row).account_gamma, {
      spent: "6",
      received: "0",
      spends: [{ is_spender: true }],
    });
    const invalid = await gql('{ account_gamma(ss58: "nope") { spent } }');
    assert.equal(
      ((invalid.errors as Row[])[0].extensions as Row).code,
      "BAD_USER_INPUT",
    );
  });
});

describe("the gamma ledger MCP tools", () => {
  const call = async (name: string, args: Row, env: Row = {}) => {
    const response = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return ((await json(response)).result as Row).structuredContent as Row;
  };

  test("get_gamma_spends and get_account_gamma serve the builders' answers", async () => {
    assert.equal((await call("get_gamma_spends", {})).spend_count, null);
    const env = ledgerEnv() as unknown as Row;
    assert.equal((await call("get_gamma_spends", {}, env)).spend_count, 1);
    const account = await call("get_account_gamma", { ss58: SS58 }, env);
    assert.equal(account.ss58, SS58);
    assert.equal(account.received, "0");
  });
});
