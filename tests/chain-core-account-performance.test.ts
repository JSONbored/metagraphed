// The reads behind one account's performance, and the same answer from REST,
// GraphQL and MCP.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import * as feed from "../src/chain-core-account-feed.ts";
import {
  loadAccountPerformance,
  performanceTargets,
  PERFORMANCE_EVENT_CAP,
  PERFORMANCE_GAIN_EVENTS,
  PERFORMANCE_REPLAY_BLOCKS,
  PERFORMANCE_RUNNING,
  PERFORMANCE_WAITING,
} from "../src/chain-core-account-performance.ts";
import type { PerformanceStateRead } from "../src/account-performance-store.ts";
import { AccountPerformanceArtifactSchema } from "../schemas-src/routes/account-performance.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { subnetAccountSs58 } from "../src/subnet-accounts.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

vi.mock("../src/chain-core-account-feed.ts", async (original) => ({
  ...(await original<typeof feed>()),
  chainCoreAccountWindow: vi.fn(),
  readChainCoreAccountFeed: vi.fn(),
  loadChainCoreAccountGroups: vi.fn(),
}));
const covered = vi.mocked(feed.chainCoreAccountWindow);
const events = vi.mocked(feed.readChainCoreAccountFeed);
const groups = vi.mocked(feed.loadChainCoreAccountGroups);

const address = (byte: number) =>
  encodeAccountId32(new Uint8Array(32).fill(byte)) as string;
const ME = address(1);
const V = address(3);
const MINE = address(5);
const POOL = subnetAccountSs58(7)!;
const NOW = Date.UTC(2026, 11, 23, 6);
const HEAD = 9_000_000;

const row = (
  event_kind: string,
  block_number: number,
  event_index: number,
  rest: Row = {},
) => ({
  block_number,
  event_index,
  extrinsic_index: 2,
  event_kind,
  hotkey: null,
  coldkey: ME,
  netuid: null,
  uid: null,
  amount_tao: "0",
  alpha_amount: null,
  observed_at: String(NOW - 1000),
  ...rest,
});
const BOUGHT = HEAD - 10;
const purchase = [
  row("StakeAdded", BOUGHT, 9, {
    hotkey: V,
    netuid: 7,
    amount_tao: "10",
    alpha_amount: "20",
  }),
  row("Transfer", BOUGHT, 8, { hotkey: ME, coldkey: POOL, amount_tao: "10" }),
];
const group = (event_kind: string, event_count: number, rest: Row = {}) => ({
  event_kind,
  netuid: 7,
  event_count,
  total_tao: 0,
  total_alpha: 3,
  first_block: BOUGHT,
  last_block: BOUGHT,
  first_observed: 1,
  last_observed: 1,
  ...rest,
});

const read = (rest: Partial<PerformanceStateRead> = {}) =>
  ({
    stake_from: 1,
    overflow: false,
    positions: [{ hotkey: V, netuid: 7, owned: false }],
    holdings: [],
    rates: [],
    balances: Array.from({ length: 9 }, (_, mark) => ({
      mark,
      rao: 100e9,
      seen: 1,
    })),
    prices: [{ netuid: 7, mark: 8, price: 0.5 }],
    usd: [],
    tenures: [{ netuid: 7, from: 1, to: null }],
    pools: [],
    owned_hotkeys: [MINE],
    owned_named: [],
    ...rest,
  }) satisfies PerformanceStateRead;

function environment({
  state = read(),
  fee = "[50000000]" as string | null,
  transferred = [] as Row[],
  rao = 0,
  marks = undefined as Row[] | undefined,
  capital = undefined as unknown,
} = {}) {
  const calls: { text: string; values: unknown[] }[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (text.includes("AS t(ms)"))
      return (
        marks ?? [
          ...(values[0] as number[]).map((ms, i) => ({
            block: HEAD - 1000 * (8 - i),
            ms: ms - 12_000,
          })),
          { block: HEAD, ms: NOW },
        ]
      );
    if (text.includes("e.args -> 5"))
      return (values[0] as number[]).map((block, i) => ({
        block,
        event: (values[1] as number[])[i],
        fee,
      }));
    if (text.includes("e.args ->> k.field"))
      return (values[0] as number[]).map((block, i) => ({
        block,
        event: (values[1] as number[])[i],
        rao,
      }));
    return transferred;
  };
  const stateRead = vi.fn(async () => state);
  return {
    calls,
    stateRead,
    env: {
      NATIVE_CHAIN_READ_STORE: { store: { query } },
      ACCOUNT_PERFORMANCE_STORE: { read: stateRead },
      ...(capital ? { STAKE_CAPITAL_STORE: capital } : {}),
    },
  };
}
const load = (env: unknown, window = "7d") =>
  loadAccountPerformance(env, ME, { window, nowMs: NOW });

beforeEach(() => {
  covered.mockReset().mockResolvedValue({ floor: 0, head: HEAD });
  events.mockReset().mockResolvedValue({ rows: purchase, partial: false });
  groups
    .mockReset()
    .mockImplementation(async (_env, [selector]) =>
      selector!.kind === "AutoStakeAdded" ? [] : [group("StakeAdded", 1)],
    );
});

test("windows mark UTC midnights, never more than 32 with the newest block", () => {
  const today = Date.UTC(2026, 11, 23);
  const week = performanceTargets("7d", NOW);
  assert.equal(week.length, 8);
  assert.equal(week[0], today - 7 * 86_400_000);
  assert.equal(week.at(-1), today);
  for (const window of ["30d", "90d"]) {
    const targets = performanceTargets(window, NOW);
    assert.equal(targets.length, 31);
    assert.equal(targets.at(-1), today);
  }
});

describe("loadAccountPerformance", () => {
  test("measures a purchase with its pool fee and its cost", async () => {
    const { env, calls, stateRead } = environment();
    const answer = await load(env);
    AccountPerformanceArtifactSchema.parse(answer);
    assert.equal(answer.status, "measured");
    assert.equal(answer.coverage!.to_block, HEAD);
    assert.equal(answer.coverage!.events_through_block, HEAD);
    assert.equal(answer.reconciliation!.swap_fees_tao, -0.05);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.equal(answer.gains!.subnets[0]!.cost_tao, 10);
    assert.equal(answer.gains!.unrealized_tao, 0);
    assert.equal(answer.delegated_by_others, null);
    // Two days of events before the first mark, the account's as a sender too.
    const [, selectors, , aggregate, page] = events.mock.calls[0]!;
    assert.equal(
      selectors[0]!.blockStart,
      HEAD - 8000 - PERFORMANCE_REPLAY_BLOCKS,
    );
    assert.deepEqual(
      selectors
        .filter((selector) => selector.side === "hotkey")
        .map((selector) => selector.kind),
      ["Transfer", "ColdkeySwapped"],
    );
    assert.equal(aggregate, false);
    assert.equal(page, PERFORMANCE_EVENT_CAP + 1);
    // The subnets its events name, and the hotkeys its stake events do.
    assert.deepEqual(stateRead.mock.calls[0]!.slice(2), [[7], [V]]);
    assert.ok(calls.every((call) => call.values.includes("finney")));
  });

  test("a fee the event does not carry stays 0", async () => {
    const answer = await load(environment({ fee: null }).env);
    assert.equal(answer.reconciliation!.swap_fees_tao, 0);
  });

  test("a long's collateral is read from its own event", async () => {
    events.mockResolvedValue({
      rows: [row("BuyLongOpened", BOUGHT + 1, 4, { netuid: 7 }), ...purchase],
      partial: false,
    });
    const { env, calls } = environment({ rao: 5e9 });
    const answer = await load(env);
    assert.equal(answer.reconciliation!.stake_sent_tao, -2.5);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    const lookup = calls.find((call) => call.text.includes("k.field"))!;
    assert.match(lookup.text, /CROSS JOIN LATERAL .* LIMIT 1\) e$/);
    assert.deepEqual(lookup.values, [
      [BOUGHT + 1],
      [4],
      ["collateral_locked"],
      "finney",
    ]);
    const kinds = events.mock.calls[0]![1].map((selector) => selector.kind);
    for (const kind of ["LongOpened", "LongExpired", "BuyLongDefaulted"])
      assert.ok(kinds.includes(kind));
  });

  test("stake another account sent has no cost, and stake sent is no sale", async () => {
    events.mockResolvedValue({
      rows: [
        row("StakeRemoved", BOUGHT + 1, 4, {
          hotkey: V,
          netuid: 7,
          amount_tao: "1",
          alpha_amount: "2",
        }),
        ...purchase,
      ],
      partial: false,
    });
    const { env, calls } = environment({
      transferred: [{ block: BOUGHT + 1, event: 4 }],
    });
    const sent = await load(env);
    assert.equal(sent.gains!.realized_tao, 0);
    // Each event is looked up by its own block, amount and direction, one
    // bounded step each: never a join over the network's stake events.
    const lookup = calls.find((call) => call.text.includes("o.added"))!;
    assert.match(lookup.text, /CROSS JOIN LATERAL .* LIMIT 1\) x$/);
    // The purchase, its transfer (this feed ignores the kinds asked for), and
    // the stake sent.
    assert.deepEqual(lookup.values, [
      [BOUGHT, BOUGHT, BOUGHT + 1],
      [8, 9, 4],
      [2, 2, 2],
      [10e9, 10e9, 1e9],
      [false, true, false],
      "finney",
      ME,
    ]);
    const received = await load(
      environment({ transferred: [{ block: BOUGHT, event: 9 }] }).env,
    );
    assert.equal(
      received.gains!.subnets[0]!.unavailable,
      "received_stake_basis_unknown",
    );
  });

  test("burned stake uses up its lots and sells nothing", async () => {
    events.mockResolvedValue({
      rows: [
        row("AlphaBurned", BOUGHT + 1, 4, {
          hotkey: V,
          netuid: 7,
          alpha_amount: "5",
        }),
        ...purchase,
      ],
      partial: false,
    });
    const answer = await load(environment().env);
    assert.equal(answer.reconciliation!.stake_burned_tao, -2.5);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    const [gain] = answer.gains!.subnets;
    assert.equal(gain!.unavailable, null);
    assert.equal(gain!.realized_tao, 0);
    assert.equal(gain!.cost_tao, 7.5);
    assert.equal(gain!.purchased_alpha, 15);
    // Both reads ask for the burns: the window's, and the whole life's.
    for (const call of events.mock.calls.slice(-2))
      assert.ok(call[1].some((selector) => selector.kind === "AlphaBurned"));
  });

  test("gains say why they are unknown", async () => {
    const reason = async (answered: Row[] | undefined) => {
      groups.mockImplementation(
        async (_env, [selector]) =>
          (selector!.kind === "AutoStakeAdded" ? undefined : answered) as never,
      );
      return (await load(environment().env)).gains!.subnets[0]!.unavailable;
    };
    assert.equal(await reason(undefined), "history_unavailable");
    for (const swap of ["ColdkeySwapped", "HotkeySwapped"])
      assert.equal(await reason([group(swap, 1)]), "keys_were_swapped");
    // One on a single subnet keeps the coldkey and the subnet (0150).
    assert.equal(await reason([group("HotkeySwappedOnSubnet", 1)]), null);
    assert.equal(
      await reason([group("StakeAdded", PERFORMANCE_GAIN_EVENTS + 1)]),
      "too_many_stake_events",
    );
    assert.equal(
      await reason([group("StakeAdded", 1), group("Transfer", 5_000)]),
      "too_many_stake_events",
    );
    // No purchase on record: all of the holding is unpurchased.
    assert.equal(await reason([group("Transfer", 1)]), null);
    events
      .mockResolvedValueOnce({ rows: purchase, partial: false })
      .mockResolvedValueOnce(undefined);
    assert.equal(await reason([group("StakeAdded", 1)]), "history_unavailable");
  });

  test("stake from before subnet pools neither fills the bound nor moves the read", async () => {
    groups.mockImplementation(async (_env, [selector]) =>
      selector!.kind === "AutoStakeAdded"
        ? []
        : [
            group("StakeRemoved", 40_000, {
              netuid: null,
              total_alpha: null,
              first_block: 75_569,
              last_block: 4_886_029,
            }),
            group("StakeAdded", 1),
          ],
    );
    const answer = await load(environment().env);
    assert.equal(answer.gains!.subnets[0]!.unavailable, null);
    assert.equal(answer.gains!.subnets[0]!.cost_tao, 10);
    const [, selectors] = events.mock.calls[1]!;
    assert.deepEqual(
      selectors.map((selector) => [selector.kind, selector.blockStart]),
      ["StakeAdded", "StakeRemoved", "AlphaBurned", "AlphaRecycled"].map(
        (kind) => [kind, BOUGHT],
      ),
    );
  });

  test("auto-staked emission is bounded by its events", async () => {
    groups.mockImplementation(async (_env, [selector]) =>
      selector!.kind === "AutoStakeAdded" ? [group("AutoStakeAdded", 5)] : [],
    );
    const answer = await load(
      environment({
        state: read({
          holdings: [{ position: 0, mark: 8, shares: 24e9, seen: HEAD }],
          rates: [{ position: 0, mark: 8, rate: 1, block: HEAD }],
        }),
      }).env,
    );
    // 24 held, 20 bought: 3 of the other 4 are in the events.
    assert.equal(answer.reconciliation!.auto_staked_tao, 1.5);
    assert.equal(answer.reconciliation!.residual_tao, 0.5);
  });

  test("stake others delegated is apart from the account's own", async () => {
    const capital = (
      pools: Row[] | null,
      own: Row[] | null,
      capturedAt = NOW,
    ) => ({
      accountPortfolio: async () => null,
      accountsTotals: async () => null,
      hotkeyPools: async (hotkeys: string[]) => {
        assert.deepEqual(hotkeys, [ME, MINE]);
        return pools && { rows: pools, capturedAt, networkTao: 1 };
      },
      accountsHoldings: async () =>
        own && {
          byColdkey: new Map(own.length ? [[ME, own]] : []),
          networkTao: 1,
          capturedAt,
        },
    });
    const delegated = async (value: ReturnType<typeof capital>) =>
      (await load(environment({ capital: value }).env)).delegated_by_others;
    assert.deepEqual(
      await delegated(
        capital(
          [{ hotkey: MINE, netuid: 7, tao: 90 }],
          [
            { hotkey: MINE, netuid: 7, tao: 30 },
            { hotkey: V, netuid: 7, tao: 500 },
          ],
        ),
      ),
      {
        hotkey_count: 1,
        delegated_tao: 60,
        captured_at: new Date(NOW).toISOString(),
      },
    );
    assert.deepEqual(await delegated(capital([], [], 0)), {
      hotkey_count: 0,
      delegated_tao: 0,
      captured_at: null,
    });
    const unpriced = [{ hotkey: MINE, netuid: 7, tao: null }];
    assert.equal((await delegated(capital(unpriced, [])))!.delegated_tao, null);
    assert.equal((await delegated(capital([], unpriced)))!.delegated_tao, null);
    assert.equal(await delegated(capital(null, [])), null);
    assert.equal(await delegated(capital([], null)), null);
  });

  test("every read that cannot be whole declines with its reason", async () => {
    const { env } = environment();
    const reason = async (given: unknown) => {
      const answer = await load(given);
      AccountPerformanceArtifactSchema.parse(answer);
      assert.equal(answer.status, "unavailable");
      assert.equal(answer.reconciliation, null);
      return answer.reason;
    };
    assert.equal(await reason({}), "store_unavailable");
    assert.equal(
      await reason({
        ACCOUNT_PERFORMANCE_STORE: env.ACCOUNT_PERFORMANCE_STORE,
      }),
      "store_unavailable",
    );
    covered.mockResolvedValueOnce(null);
    assert.equal(await reason(env), "history_incomplete");
    assert.equal(
      await reason(environment({ marks: [{ block: HEAD + 1, ms: NOW }] }).env),
      "history_incomplete",
    );
    events.mockResolvedValueOnce(undefined);
    assert.equal(await reason(env), "history_incomplete");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    covered.mockRejectedValueOnce(new Error("offline"));
    assert.equal(await reason(env), "read_failed");
    assert.equal(logged.mock.calls.length, 1);
    logged.mockRestore();
    // None of those is reused, and an account past a bound is.
    events.mockResolvedValueOnce({
      rows: Array.from({ length: PERFORMANCE_EVENT_CAP + 1 }, () =>
        row("Deposit", 1, 1),
      ),
      partial: false,
    });
    assert.equal(await reason(env), "too_many_events");
    const reads = events.mock.calls.length;
    assert.equal(await reason(env), "too_many_events");
    assert.equal(events.mock.calls.length, reads);
    assert.equal(
      await reason(environment({ state: read({ overflow: true }) }).env),
      "too_many_positions",
    );
  });

  test("one account and window is one read, however often it is asked for", async () => {
    const { env, stateRead } = environment();
    const [first, second] = await Promise.all([load(env), load(env)]);
    assert.equal(first, second);
    assert.equal(await load(env), first);
    assert.equal(stateRead.mock.calls.length, 1);
    await load(env, "30d");
    assert.equal(stateRead.mock.calls.length, 2);
  });

  test("different accounts past the queue are refused before any read", async () => {
    const { env, stateRead } = environment();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    covered.mockImplementation(async () => {
      await held;
      return { floor: 0, head: HEAD };
    });
    const total = PERFORMANCE_RUNNING + PERFORMANCE_WAITING + 3;
    const asked = Array.from({ length: total }, (_, i) =>
      loadAccountPerformance(env, address(50 + i), {
        window: "7d",
        nowMs: NOW,
      }),
    );
    await Promise.resolve();
    assert.equal(covered.mock.calls.length, PERFORMANCE_RUNNING);
    release();
    const reasons = (await Promise.all(asked)).map((answer) => answer.reason);
    assert.equal(reasons.filter((reason) => reason === "busy").length, 3);
    assert.equal(stateRead.mock.calls.length, total - 3);
  });
});

describe("the three interfaces", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown) =>
    handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/${path}`),
      env as Env,
      ctx,
    );

  test("REST, GraphQL and MCP give one answer", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    try {
      const { env, stateRead } = environment();
      const res = await get(`accounts/${ME}/performance?window=7d`, env);
      assert.equal(res.status, 200);
      const rest = ((await res.json()) as Row).data as Row;
      assert.equal(rest.status, "measured");
      const answer = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ account_performance(ss58: "${ME}", window: "7d") {
              status reason begin { block value_tao unavailable }
              reconciliation { begin_tao swap_fees_tao residual_tao end_tao }
              gains { lot_method subnets { netuid cost_tao unavailable } }
              transactions { kind tao alpha }
            } }`,
          }),
        }),
        env as unknown as Env,
      );
      const graph = (await answer.json()) as Row;
      assert.equal(graph.errors, undefined);
      const shared = (graph.data as Row).account_performance as Row;
      const tool = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "get_account_performance",
              arguments: { ss58: ME, window: "7d" },
            },
          }),
        }),
        { ...createLocalArtifactEnv(), ...env } as never,
        ctx as never,
      );
      const { result } = (await tool.json()) as {
        result: { structuredContent: Row };
      };
      const mcp = result.structuredContent;
      assert.deepEqual(mcp.reconciliation, rest.reconciliation);
      assert.deepEqual(mcp.points, rest.points);
      for (const [key, value] of Object.entries(shared.reconciliation as Row))
        assert.equal(value, (rest.reconciliation as Row)[key], key);
      assert.equal(
        (shared.transactions as Row[])[0]!.kind,
        (rest.transactions as Row[])[0]!.kind,
      );
      // The three asked for one account: one read answered them all.
      assert.equal(stateRead.mock.calls.length, 1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a document cannot alias its way to a third account", async () => {
    const query = (count: number) =>
      `{ ${Array.from(
        { length: count },
        (_, i) => `a${i}: account_performance(ss58: "${ME}") { status }`,
      ).join(" ")} }`;
    const ask = async (count: number) => {
      const answer = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: query(count) }),
        }),
        {} as Env,
      );
      return ((await answer.json()) as Row).errors as Row[] | undefined;
    };
    assert.equal(await ask(2), undefined);
    assert.match(String((await ask(3))![0]!.message), /complexity/i);
  });

  test("defaults, refusals and the decline", async () => {
    const declined = await get(`accounts/${ME}/performance`, {});
    assert.equal(declined.status, 200);
    const data = ((await declined.json()) as Row).data as Row;
    assert.equal(data.window, "30d");
    assert.equal(data.reason, "store_unavailable");
    assert.equal(
      (await get(`accounts/${ME}/performance?window=1y`, {})).status,
      400,
    );
    assert.equal(
      (await get(`testnet/accounts/${ME}/performance`, {})).status,
      404,
    );
    const tool = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_account_performance", arguments: { ss58: ME } },
        }),
      }),
      createLocalArtifactEnv() as never,
      ctx as never,
    );
    const { result } = (await tool.json()) as {
      result: { structuredContent: Row };
    };
    assert.equal(result.structuredContent.window, "30d");
  });
});
