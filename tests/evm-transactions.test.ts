// The EVM transaction explorer: the pure builders over a real transaction's
// shape, the loaders against a fake chain core (each read answered by the
// statement it is), and the REST, GraphQL and MCP surfaces.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildEvmTransaction,
  loadEvmTransaction,
  loadEvmTransactionFeed,
  summarizeExecuted,
  transactionFields,
  transactionLogs,
} from "../src/evm-transactions.ts";
import {
  loadEvmTransactionKeyHotTier,
  type ChainEventApi,
} from "../src/chain-core-detail.ts";
import {
  EvmTransactionArtifactSchema,
  EvmTransactionsArtifactSchema,
} from "../schemas-src/routes/evm-transactions.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import {
  EVM_TRANSACTIONS_LIMIT_DEFAULT,
  EVM_TRANSACTIONS_LIMIT_MAX,
} from "../src/route-limits.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const HASH =
  "0x9f4b6b92112f1721e0af6804f8064478c807b2be6e470406a37db59aed43ab95";
const FROM = "0xe3198138d2665fdf8ca71953260604e2115252e0";
const TO = "0x51a6150400ed9f0ae240f5d1b15e3b45fc4339c7";
const TOPIC_A =
  "0x198d6990ef96613a9026203077e422916918b03ff47f0be6bee7b02d8e139ef0";
const TOPIC_B = `0x${"00".repeat(32)}`;
const BLOCK = 9_646_243;
const XT = 3;
const BLOOM = "ab".repeat(256);

const bytes = (hex: string) => [Array.from(Buffer.from(hex.slice(2), "hex"))];

/** Block 9,646,243's transaction, as chain.chain_event_rows holds it. */
function eventRows(): Row[] {
  const at = 1_796_359_092_000;
  return [
    {
      block_number: BLOCK,
      event_index: 165,
      pallet: "Balances",
      method: "Withdraw",
      args: JSON.stringify({ who: bytes(`0x${"11".repeat(32)}`), amount: 1 }),
      phase: "ApplyExtrinsic",
      extrinsic_index: XT,
      observed_at: at,
    },
    {
      block_number: BLOCK,
      event_index: 166,
      pallet: "EVM",
      method: "Log",
      args: JSON.stringify({
        log: { address: bytes(TO), topics: [TOPIC_A], data: "0x0102" },
      }),
      phase: "ApplyExtrinsic",
      extrinsic_index: XT,
      observed_at: at,
    },
    {
      block_number: BLOCK,
      event_index: 167,
      pallet: "EVM",
      method: "Log",
      args: JSON.stringify({
        log: { address: bytes(TO), topics: [TOPIC_A, TOPIC_B], data: "0x" },
      }),
      phase: "ApplyExtrinsic",
      extrinsic_index: XT,
      observed_at: at,
    },
    {
      block_number: BLOCK,
      event_index: 168,
      pallet: "Ethereum",
      method: "Executed",
      args: JSON.stringify({
        to: bytes(TO),
        from: bytes(FROM),
        extra_data: [],
        exit_reason: { name: "Succeed", values: ["Stopped"] },
        transaction_hash: HASH,
      }),
      phase: "ApplyExtrinsic",
      extrinsic_index: XT,
      observed_at: at,
    },
    // Another extrinsic's log, which is not this transaction's.
    {
      block_number: BLOCK,
      event_index: 170,
      pallet: "EVM",
      method: "Log",
      args: JSON.stringify({
        log: { address: bytes(FROM), topics: [], data: "0x" },
      }),
      phase: "ApplyExtrinsic",
      extrinsic_index: XT + 1,
      observed_at: at,
    },
  ];
}

/** Its Ethereum.transact extrinsic, as chain.extrinsic_rows holds it. */
function extrinsicRow(): Row {
  return {
    block_number: BLOCK,
    extrinsic_index: XT,
    extrinsic_hash: `0x${"cd".repeat(32)}`,
    signer: null,
    call_module: "Ethereum",
    call_function: "transact",
    success: true,
    fee_tao: null,
    tip_tao: null,
    call_args: JSON.stringify([
      {
        name: "transaction",
        type: "TransactionV3",
        value: {
          name: "Legacy",
          values: [
            {
              input: [172, 30, 93, 191],
              nonce: [[1555, 0, 0, 0]],
              value: [[0, 0, 0, 0]],
              action: { name: "Call", values: [bytes(TO)] },
              gas_limit: [[150000, 0, 0, 0]],
              gas_price: [[10000000000, 0, 0, 0]],
              signature: {
                r: bytes(`0x${"0a".repeat(32)}`),
                s: bytes(`0x${"0b".repeat(32)}`),
                v: 1963,
              },
            },
          ],
        },
      },
    ]),
    observed_at: 1_796_359_092_000,
  };
}

interface Fake {
  key?: Row | "fail";
  events?: Row[] | "fail";
  feed?: Row[];
  coverage?: Row;
}

/** The id the fake core holds Ethereum.Executed under. */
const EXECUTED_KIND = 77;

/** A chain core that answers each statement by what it reads. */
function chainCore(fake: Fake) {
  const seen: { text: string; values: unknown[] }[] = [];
  const store = {
    async query(text: string, values: unknown[] = []) {
      seen.push({ text, values });
      if (text.includes("chain.evm_transactions")) {
        if (fake.key === "fail") throw new Error("relation does not exist");
        return fake.key ? [fake.key] : [];
      }
      if (text.includes("chain.coverage"))
        return fake.coverage ? [fake.coverage] : [];
      if (text.startsWith("SELECT kind FROM chain.event_kinds"))
        return [{ kind: EXECUTED_KIND }];
      if (text.includes("FROM chain.events")) return fake.feed ?? [];
      if (text.includes("FROM chain.chain_event_rows")) {
        if (fake.events === "fail") throw new Error("statement timeout");
        return fake.events ?? [];
      }
      if (text.includes("FROM chain.extrinsic_rows")) return [extrinsicRow()];
      if (text.includes("FROM chain.account_event_rows")) return [];
      throw new Error(`unexpected statement: ${text}`);
    },
  };
  return { env: { NATIVE_CHAIN_READ_STORE: { store } }, seen };
}

const FOUND: Row = {
  block_number: String(BLOCK),
  event_index: 168,
  gas_used: "21000",
  logs_bloom: BLOOM,
  indexed: true,
};

describe("the builders", () => {
  const events = (): ChainEventApi[] =>
    eventRows().map((row) => ({
      block_number: row.block_number as number,
      event_index: row.event_index as number,
      pallet: row.pallet,
      method: row.method,
      args: JSON.parse(row.args as string),
      phase: row.phase,
      extrinsic_index: row.extrinsic_index as number,
      observed_at: row.observed_at as number,
      summary: null,
    }));

  test("an Executed event with decoded args is a summary; any other event is not", () => {
    const decoded = {
      ...events()[3]!,
      args: {
        to: TO,
        from: FROM,
        exit_reason: { name: "Revert", values: ["Reverted"] },
        transaction_hash: HASH.toUpperCase().replace("0X", "0x"),
      },
    };
    assert.deepEqual(summarizeExecuted(decoded), {
      hash: HASH,
      block_number: BLOCK,
      event_index: 168,
      extrinsic_index: XT,
      observed_at: 1_796_359_092_000,
      from: FROM,
      to: TO,
      status: "reverted",
      exit_reason: "Reverted",
    });
    assert.equal(summarizeExecuted(events()[1]!), null);
    assert.equal(
      summarizeExecuted({ ...decoded, args: { transaction_hash: "0x12" } }),
      null,
    );
  });

  test("a transaction's logs are its extrinsic's, before its Executed event", () => {
    const executed = {
      hash: HASH,
      block_number: BLOCK,
      event_index: 168,
      extrinsic_index: XT,
      observed_at: null,
      from: FROM,
      to: TO,
      status: "success" as const,
      exit_reason: "Stopped",
    };
    const decoded = events().map((event) =>
      event.method === "Log"
        ? {
            ...event,
            args: {
              log: {
                ...(event.args as Row).log,
                address: `0x${Buffer.from(
                  ((event.args as Row).log as Row).address[0],
                ).toString("hex")}`,
              },
            },
          }
        : event,
    );
    const logs = transactionLogs(decoded, executed);
    assert.deepEqual(
      logs.map((log) => [log.index, log.event_index, log.topics.length]),
      [
        [0, 166, 1],
        [1, 167, 2],
      ],
    );
    assert.equal(logs[0]!.address, TO);
    assert.equal(logs[0]!.data, "0x0102");
  });

  test("the transaction's variant and fields come from the decoded call; a create names its contract", () => {
    const extrinsic = {
      call_module: "Ethereum",
      call_function: "transact",
      call_args: [
        {
          name: "transaction",
          type: "TransactionV3",
          value: {
            EIP1559: {
              chain_id: 964,
              nonce: "7",
              value: "1500000000000000000",
              action: { name: "Create", values: [] },
              gas_limit: "3000000",
              max_fee_per_gas: "20000000000",
              max_priority_fee_per_gas: "0",
              input: [96, 128],
            },
          },
        },
      ],
    };
    assert.equal(transactionFields(extrinsic).type, "eip1559");
    assert.deepEqual(transactionFields({ call_module: "Balances" }), {
      type: null,
      fields: null,
    });
    const summary = summarizeExecuted({
      ...events()[3]!,
      args: { to: TO, from: FROM, transaction_hash: HASH },
    })!;
    const detail = buildEvmTransaction(summary, [], extrinsic, {
      gas_used: null,
      logs_bloom: null,
    });
    assert.equal(detail.action, "create");
    assert.equal(detail.contract_address, TO);
    assert.equal(detail.chain_id, "964");
    assert.equal(detail.value, "1500000000000000000");
    assert.equal(detail.gas_price, null);
    assert.equal(detail.max_fee_per_gas, "20000000000");
    assert.equal(detail.input, "0x6080");
    assert.equal(detail.gas_used, null);
    assert.equal(detail.status, null);
    EvmTransactionArtifactSchema.parse(detail);
  });
});

describe("loadEvmTransaction against the chain core", () => {
  test("a hash the index holds: its event, logs, transaction and receipt", async () => {
    const { env, seen } = chainCore({ key: FOUND, events: eventRows() });
    const answer = await loadEvmTransaction(
      env,
      HASH.toUpperCase().replace("0X", "0x"),
    );
    assert.equal(answer.kind, "answer");
    const data = (answer as { data: Row }).data;
    EvmTransactionArtifactSchema.parse(data);
    assert.equal(data.hash, HASH);
    assert.equal(data.from, FROM);
    assert.equal(data.to, TO);
    assert.equal(data.status, "success");
    assert.equal(data.exit_reason, "Stopped");
    assert.equal(data.type, "legacy");
    assert.equal(data.action, "call");
    assert.equal(data.contract_address, null);
    assert.equal(data.nonce, "1555");
    assert.equal(data.gas_price, "10000000000");
    assert.equal(data.gas_limit, "150000");
    assert.equal(data.input, "0xac1e5dbf");
    assert.equal(data.gas_used, 21000);
    assert.equal(data.logs_bloom, `0x${BLOOM}`);
    assert.equal(data.log_count, 2);
    // The hash is looked up lowercased, without its 0x.
    const key = seen.find((s) => s.text.includes("chain.evm_transactions"))!;
    assert.equal(key.values.at(-1), HASH.slice(2));
  });

  test("a receipt not posted yet is null, never 0", async () => {
    const { env } = chainCore({
      key: { ...FOUND, gas_used: null, logs_bloom: null },
      events: eventRows(),
    });
    const answer = await loadEvmTransaction(env, HASH);
    const data = (answer as { data: Row }).data;
    assert.equal(data.gas_used, null);
    assert.equal(data.logs_bloom, null);
  });

  test("a missing hash is a miss only once the fill is done", async () => {
    const empty = {
      block_number: null,
      event_index: null,
      gas_used: null,
      logs_bloom: null,
    };
    const pending = chainCore({ key: { ...empty, indexed: false } });
    assert.deepEqual(await loadEvmTransaction(pending.env, HASH), {
      kind: "pending",
    });
    const done = chainCore({
      key: { ...empty, indexed: true },
      coverage: { floor: 9_000_000, head: BLOCK, observed: 1 },
    });
    assert.deepEqual(await loadEvmTransaction(done.env, HASH), {
      kind: "miss",
      floor: 9_000_000,
      head: BLOCK,
    });
  });

  test("an unreadable index, an unbound core or an event that is not the hash's is unavailable", async () => {
    assert.deepEqual(
      await loadEvmTransaction(chainCore({ key: "fail" }).env, HASH),
      { kind: "unavailable" },
    );
    assert.deepEqual(await loadEvmTransaction({}, HASH), {
      kind: "unavailable",
    });
    const moved = chainCore({
      key: { ...FOUND, event_index: 167 },
      events: eventRows(),
    });
    assert.deepEqual(await loadEvmTransaction(moved.env, HASH), {
      kind: "unavailable",
    });
  });
});

describe("loadEvmTransactionFeed", () => {
  const executed = () => eventRows().filter((row) => row.method === "Executed");

  test("a full page carries the cursor of its last row; a short page ends", async () => {
    const { env, seen } = chainCore({ feed: executed() });
    const full = await loadEvmTransactionFeed(env, { limit: 1, cursor: null });
    EvmTransactionsArtifactSchema.parse(full);
    assert.equal(full!.count, 1);
    assert.equal(full!.next_cursor, `${BLOCK}.168`);
    assert.equal(full!.transactions[0]!.hash, HASH);
    const [kinds, feed] = seen;
    assert.deepEqual(kinds!.values, ["Ethereum", "Executed"]);
    assert.match(feed!.text, /FROM chain\.events/);
    assert.deepEqual(feed!.values, ["finney", EXECUTED_KIND, 1]);

    const short = await loadEvmTransactionFeed(env, { limit: 5, cursor: null });
    assert.equal(short!.next_cursor, null);
  });

  test("a cursor seeks below its row; a malformed one or an unbound core is null", async () => {
    const { env, seen } = chainCore({ feed: [] });
    await loadEvmTransactionFeed(env, { limit: 5, cursor: `${BLOCK}.168` });
    const feed = seen.find((s) => s.text.includes("FROM chain.events"))!;
    assert.deepEqual(feed.values, [
      "finney",
      EXECUTED_KIND,
      BLOCK,
      BLOCK,
      168,
      5,
    ]);
    assert.equal(
      await loadEvmTransactionFeed(env, { limit: 5, cursor: "nope" }),
      null,
    );
    assert.equal(
      await loadEvmTransactionFeed({}, { limit: 5, cursor: null }),
      null,
    );
  });
});

describe("the REST, GraphQL and MCP surfaces", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );

  test("the routes serve, refuse and decline", async () => {
    const bound = chainCore({ key: FOUND, events: eventRows(), feed: [] }).env;
    const one = await get(`/api/v1/evm/transactions/${HASH}`, bound);
    assert.equal(one.status, 200);
    assert.equal((((await one.json()) as Row).data as Row).log_count, 2);
    const feed = await get("/api/v1/evm/transactions?limit=5", bound);
    assert.equal(feed.status, 200);
    assert.equal((((await feed.json()) as Row).data as Row).count, 0);

    assert.equal((await get("/api/v1/evm/transactions/0x12", {})).status, 400);
    assert.equal(
      (await get("/api/v1/evm/transactions?cursor=nope", bound)).status,
      400,
    );
    assert.equal(
      (await get("/api/v1/evm/transactions?limit=500", bound)).status,
      400,
    );
    assert.equal(
      (await get(`/api/v1/testnet/evm/transactions/${HASH}`, bound)).status,
      404,
    );
    const unbound = await get(`/api/v1/evm/transactions/${HASH}`, {});
    assert.equal(unbound.status, 503);
    const pending = await get(
      `/api/v1/evm/transactions/${HASH}`,
      chainCore({
        key: { block_number: null, event_index: null, indexed: false },
      }).env,
    );
    assert.equal(pending.status, 503);
    assert.equal(
      (((await pending.json()) as Row).error as Row).code,
      "evm_index_pending",
    );
    const missing = await get(
      `/api/v1/evm/transactions/${HASH}`,
      chainCore({
        key: { block_number: null, event_index: null, indexed: true },
        coverage: { floor: 1, head: 2, observed: 1 },
      }).env,
    );
    assert.equal(missing.status, 404);
  });

  test("both routes spend the caller's data budget, and a spent one reads nothing", async () => {
    const core = chainCore({ key: FOUND, events: eventRows(), feed: [] });
    let limited = 0;
    const env = {
      ...core.env,
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    };
    assert.equal((await get("/api/v1/evm/transactions", env)).status, 429);
    assert.equal(
      (await get(`/api/v1/evm/transactions/${HASH}`, env)).status,
      429,
    );
    assert.equal(limited, 2);
    assert.deepEqual(core.seen, []);
  });

  test("evm_transaction and evm_transactions preserve epoch milliseconds", async () => {
    const events = eventRows();
    const env = {
      ...createLocalArtifactEnv(),
      ...chainCore({
        key: FOUND,
        events,
        feed: events.filter((row) => row.method === "Executed"),
      }).env,
    };
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{
            evm_transaction(hash: "${HASH}") {
              hash status log_count logs { index address } gas_used observed_at
            }
            evm_transactions(limit: 5) {
              count next_cursor transactions { hash observed_at }
            }
          }`,
        }),
      }),
      env as unknown as Env,
    );
    const body = (await res.json()) as Row;
    assert.equal(body.errors, undefined);
    assert.deepEqual((body.data as Row).evm_transaction, {
      hash: HASH,
      status: "success",
      log_count: 2,
      logs: [
        { index: 0, address: TO },
        { index: 1, address: TO },
      ],
      gas_used: 21000,
      observed_at: 1_796_359_092_000,
    });
    assert.deepEqual((body.data as Row).evm_transactions, {
      count: 1,
      next_cursor: null,
      transactions: [{ hash: HASH, observed_at: 1_796_359_092_000 }],
    });
  });

  test("a cursor past the safe integers and a short hash are the caller's errors", async () => {
    const bound = chainCore({ key: FOUND, events: eventRows(), feed: [] }).env;
    // Matches the published block_number.event_index pattern, so it passes
    // dispatch, but its block part cannot survive a Number round-trip.
    const unsafe = "99999999999999999.1";
    const rest = await get(`/api/v1/evm/transactions?cursor=${unsafe}`, bound);
    assert.equal(rest.status, 400);
    assert.equal(rest.headers.get("x-metagraph-error-code"), "invalid_cursor");
    const env = { ...createLocalArtifactEnv(), ...bound };
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ a: evm_transactions(cursor: "${unsafe}") { count } b: evm_transaction(hash: "0x12") { hash } }`,
        }),
      }),
      env as unknown as Env,
    );
    const errors = ((await res.json()) as Row).errors as Row[];
    assert.ok(Array.isArray(errors) && errors.length >= 1);
    for (const error of errors) {
      assert.equal((error.extensions as Row).code, "BAD_USER_INPUT");
    }
  });

  test("a GraphQL limit past the route's maximum never reaches the SQL", async () => {
    const core = chainCore({ feed: [] });
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "{ evm_transactions(limit: 100000) { count } }",
        }),
      }),
      { ...createLocalArtifactEnv(), ...core.env } as unknown as Env,
    );
    const body = (await res.json()) as Row;
    const reads = core.seen.filter((s) => s.text.includes("FROM chain.events"));
    // Refused at dispatch, or read with the clamped limit: never 100000.
    assert.ok(body.errors !== undefined || reads.length > 0);
    for (const read of reads) {
      assert.ok(Number(read.values.at(-1)) <= EVM_TRANSACTIONS_LIMIT_MAX);
    }
  });

  test("get_evm_transaction answers the same transaction", async () => {
    const env = {
      ...createLocalArtifactEnv(),
      ...chainCore({ key: FOUND, events: eventRows() }).env,
    };
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_evm_transaction", arguments: { hash: HASH } },
        }),
      }),
      env as never,
      ctx as never,
    );
    const data = ((await res.json()) as Row).result as Row;
    const tx = data.structuredContent as Row;
    assert.equal(tx.hash, HASH);
    assert.equal(tx.log_count, 2);
  });
});

describe("decoding edges and refusals on every surface", () => {
  const ev = (over: Row): ChainEventApi =>
    ({
      pallet: "Ethereum",
      method: "Executed",
      block_number: BLOCK,
      event_index: 9,
      extrinsic_index: XT,
      observed_at: null,
      args: { transaction_hash: HASH, from: FROM, to: TO },
      ...over,
    }) as unknown as ChainEventApi;
  const reason = (exit_reason: unknown) =>
    summarizeExecuted(
      ev({ args: { transaction_hash: HASH, from: FROM, to: TO, exit_reason } }),
    );

  test("an exit reason in every shape the decoder emits", () => {
    assert.deepEqual(
      [
        reason({ name: "Error", values: [{ name: "OutOfGas", values: [] }] }),
        reason({ name: "Revert", values: [{ Reverted: null }] }),
        reason({ name: "Revert", values: [{}] }),
        reason({ name: "Fatal", values: [[1]] }),
        reason({ name: "Unknown", values: [] }),
        reason("Succeed"),
      ].map((s) => [s!.status, s!.exit_reason]),
      [
        ["error", "OutOfGas"],
        ["reverted", "Reverted"],
        ["reverted", null],
        ["fatal", null],
        [null, null],
        [null, null],
      ],
    );
    assert.equal(summarizeExecuted(ev({ args: null })), null);
    assert.equal(summarizeExecuted(ev({ block_number: null })), null);
    assert.equal(summarizeExecuted(ev({ method: "Log" })), null);
    const bad = summarizeExecuted(
      ev({ args: { transaction_hash: HASH, from: 7, to: "0x12" } }),
    );
    assert.deepEqual([bad!.from, bad!.to], [null, null]);
  });

  test("only the transaction's own earlier logs count, in any byte shape", () => {
    const executed = summarizeExecuted(ev({}))!;
    const log = (over: Row) =>
      ev({ pallet: "EVM", method: "Log", event_index: 1, ...over });
    const logs = transactionLogs(
      [
        log({ args: null }),
        log({
          event_index: 2,
          args: {
            log: { address: TO, topics: [[[1, 255]], "0xZZ", 3], data: "0xAB" },
          },
        }),
        log({ event_index: 3, args: { log: { topics: "x", data: "0xabc" } } }),
        log({ event_index: 4, pallet: "Balances" }),
        log({ event_index: 5, extrinsic_index: XT + 1 }),
        log({ event_index: null }),
        log({ event_index: 9 }),
      ],
      executed,
    );
    assert.deepEqual(
      logs.map((l) => [l.event_index, l.address, l.topics, l.data]),
      [
        [1, null, [], null],
        [2, TO, ["0x01ff"], "0xab"],
        [3, null, [], null],
      ],
    );
    assert.deepEqual(
      transactionLogs([log({})], { ...executed, extrinsic_index: null }),
      [],
    );
  });

  test("a transact call in each argument shape, and the actions it names", () => {
    const xt = (call_args: unknown) => ({
      call_module: "Ethereum",
      call_function: "transact",
      call_args,
    });
    const none = { type: null, fields: null };
    assert.deepEqual(transactionFields(null), none);
    assert.deepEqual(transactionFields({ call_module: "Balances" }), none);
    assert.deepEqual(transactionFields(xt([{ name: "other" }])), none);
    assert.deepEqual(
      transactionFields(xt({ transaction: { A: {}, B: {} } })),
      none,
    );
    assert.deepEqual(
      transactionFields(xt({ transaction: { Legacy: [1] } })),
      none,
    );
    assert.deepEqual(
      transactionFields(xt({ transaction: { Legacy: { nonce: 1 } } })),
      {
        type: "legacy",
        fields: { nonce: 1 },
      },
    );
    const executed = summarizeExecuted(ev({}))!;
    const actionOf = (action: unknown, extra: Row = {}) =>
      buildEvmTransaction(
        executed,
        [],
        xt({ transaction: { EIP1559: { action, ...extra } } }),
        { gas_used: null, logs_bloom: null },
      );
    assert.deepEqual(
      [
        "Create",
        { name: "Create", values: [] },
        { name: "Call", values: [TO] },
        { name: "Other", values: [] },
        { Call: TO },
        { Create: null },
        {},
        [TO],
      ].map((a) => actionOf(a).action),
      ["create", "create", "call", null, "call", "create", null, null],
    );
    const created = actionOf("Create", {
      nonce: 4,
      value: -1,
      input: [[0, 1]],
    });
    assert.deepEqual(
      [created.contract_address, created.nonce, created.value, created.input],
      [TO, "4", null, "0x0001"],
    );
  });

  const gql = async (query: string, core: Row) => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }),
      }),
      { ...createLocalArtifactEnv(), ...core } as unknown as Env,
    );
    return (await res.json()) as Row;
  };
  const codes = (body: Row) =>
    ((body.errors ?? []) as Row[]).map((e) => (e.extensions as Row).code);
  const one = `{ evm_transaction(hash: "${HASH}") { hash } }`;
  const missing = { block_number: null, indexed: true };

  test("GraphQL: a miss is null; pending and a failed read are errors", async () => {
    const miss = await gql(one, chainCore({ key: missing }).env);
    assert.equal((miss.data as Row).evm_transaction, null);
    const pending = await gql(
      one,
      chainCore({ key: { ...missing, indexed: false } }).env,
    );
    assert.deepEqual(codes(pending), ["EVM_INDEX_PENDING"]);
    const failed = await gql(one, chainCore({ key: "fail" }).env);
    assert.deepEqual(codes(failed), ["EVM_TRANSACTIONS_UNAVAILABLE"]);
    const feed = await gql("{ evm_transactions { count } }", {});
    assert.deepEqual(codes(feed), ["EVM_TRANSACTIONS_UNAVAILABLE"]);
  });

  test("the loader: a lost event, an unbound coverage and no extrinsic", async () => {
    const lost = await loadEvmTransaction(
      chainCore({ key: FOUND, events: [] }).env,
      HASH,
    );
    assert.equal(lost.kind, "unavailable");
    const miss = await loadEvmTransaction(
      chainCore({ key: missing }).env,
      HASH,
    );
    assert.deepEqual(miss, { kind: "miss", floor: null, head: null });
    const unread = await loadEvmTransaction(
      chainCore({ key: FOUND, events: "fail" }).env,
      HASH,
    );
    assert.deepEqual(unread, { kind: "unavailable" });
    const outside = chainCore({
      key: FOUND,
      events: eventRows().map((row) =>
        row.event_index === FOUND.event_index
          ? { ...row, extrinsic_index: null }
          : row,
      ),
    });
    const bare = await loadEvmTransaction(outside.env, HASH);
    assert.equal(bare.kind, "answer");
    assert.ok(!outside.seen.some((s) => s.text.includes("extrinsic_rows")));
  });

  test("GraphQL: a null limit reads the route's default page", async () => {
    const core = chainCore({ feed: [] });
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "{ evm_transactions(limit: null) { count } }",
        }),
      }),
      { ...createLocalArtifactEnv(), ...core.env } as unknown as Env,
    );
    const body = (await res.json()) as Row;
    assert.equal(body.errors, undefined);
    const reads = core.seen.filter((s) => s.text.includes("FROM chain.events"));
    assert.equal(reads.length, 1);
    assert.equal(
      Number(reads[0]!.values.at(-1)),
      EVM_TRANSACTIONS_LIMIT_DEFAULT,
    );
  });

  test("the key read refuses a bad hash and a row it cannot place", async () => {
    const { env, seen } = chainCore({ key: FOUND });
    assert.equal(await loadEvmTransactionKeyHotTier(env, "XYZ"), null);
    assert.equal(seen.length, 0);
    const odd = chainCore({ key: { ...FOUND, event_index: "x" } }).env;
    assert.equal(await loadEvmTransactionKeyHotTier(odd, HASH.slice(2)), null);
  });

  test("REST: a miss with no coverage row still says it is a miss", async () => {
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/evm/transactions/${HASH}`),
      chainCore({ key: missing }).env as unknown as Env,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    assert.equal(res.status, 404);
  });

  const mcp = async (name: string, args: Row, env: unknown) => {
    const res = await handleMcpRequest(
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
      { ...createLocalArtifactEnv(), ...(env as Row) } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return JSON.stringify(await res.json());
  };

  test("MCP: the feed and the lookup refuse, miss and decline", async () => {
    const page = await mcp(
      "list_evm_transactions",
      { limit: 500 },
      chainCore({ feed: [] }).env,
    );
    assert.match(page, /"count":0/);
    assert.match(
      await mcp("list_evm_transactions", { cursor: "99999999999999999.1" }, {}),
      /invalid_params/,
    );
    assert.match(
      await mcp("list_evm_transactions", {}, {}),
      /evm_transactions_unavailable/,
    );
    const get = (key: Row | "fail") =>
      mcp("get_evm_transaction", { hash: HASH }, chainCore({ key }).env);
    assert.match(await get(missing), /not_found/);
    assert.match(
      await get({ ...missing, indexed: false }),
      /evm_index_pending/,
    );
    assert.match(await get("fail"), /evm_transactions_unavailable/);
  });
});
