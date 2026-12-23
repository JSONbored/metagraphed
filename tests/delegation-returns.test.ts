// Delegation returns side by side: the pure comparison, the state and market
// reads behind it, and the one answer REST, GraphQL and MCP share.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { DelegationReturnsArtifactSchema } from "../schemas-src/routes/delegation-returns.ts";
import {
  aggregateReturns,
  delegationReturns,
  type DelegationEpoch,
  type DelegationQuery,
} from "../src/delegation-returns.ts";
import { poolPerformance } from "../src/alpha-pool-performance.ts";
import { readPoolPerformance } from "../src/db/alpha-pool-performance.ts";
import { createStateAlphaPoolsStore } from "../src/db/state-alpha-pools.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { heldRead } from "../src/held-read.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

const DAY = 86_400_000;
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const ss58 = (n: number) =>
  encodeAccountId32(new Uint8Array(32).fill(n)) as string;
const [A, B, C] = [hex(1), hex(2), hex(3)];

function epoch(
  days_ago: number,
  pools: DelegationEpoch["pools"],
  over: Partial<DelegationEpoch> = {},
): DelegationEpoch {
  const block_number = 1_000_000 - days_ago * 7200;
  const at = new Date(Date.UTC(2026, 11, 1) - days_ago * DAY).toISOString();
  return {
    netuid: 7,
    registered_at_block: 10,
    days_ago,
    block_number,
    epoch_block: block_number - 5,
    captured_at: at,
    permits: days_ago === 0 ? [A, B, C] : null,
    pools,
    spot_block: block_number,
    spot_at: at,
    rao_per_alpha: "10000",
    eth_block: block_number,
    usd_at: at,
    usd_per_tao: "100",
    ...over,
  };
}

/** Rewards of 10% beside an unrewarded deposit, and a pool that is new. */
const WEEK = Array.from({ length: 8 }, (_, day) => {
  const last = day === 0;
  const deposit = last ? "9000" : "3000";
  const pools: NonNullable<DelegationEpoch["pools"]> = [
    [A, last ? "1100" : "1000", "50", "0"],
    [B, deposit, deposit, "0"],
  ];
  if (last) pools.push([C, "500", "500", "0"]);
  return epoch(
    day,
    pools,
    last ? { rao_per_alpha: "5000", usd_per_tao: "120" } : {},
  );
});

function env(
  epochs: DelegationEpoch[] | Error,
  queries: DelegationQuery[] = [],
) {
  const none = async () => null;
  return {
    ALPHA_POOLS_STORE: {
      pools: none,
      holders: none,
      history: none,
      returns: async (query: DelegationQuery) => {
        queries.push(query);
        if (epochs instanceof Error) throw epochs;
        return { hotkey: query.hotkey === null ? null : A, epochs };
      },
    },
  };
}

const read = async (epochs: DelegationEpoch[], input: Row = { netuid: 7 }) => {
  const result = await delegationReturns(env(epochs), input);
  return DelegationReturnsArtifactSchema.parse(result.data);
};
const close = (actual: number | null | undefined, expected: number) =>
  assert.ok(Math.abs(actual! - expected) < 1e-12, `${actual} ${expected}`);

describe("comparing one subnet's validators", () => {
  test("ranks constant-share returns: a deposit earns nothing, a new pool is unmeasured", async () => {
    const data = await read(WEEK);
    assert.equal(data.sampling, "daily");
    assert.equal(data.count, 3);
    assert.deepEqual(
      data.returns.map((row) => row.hotkey),
      [ss58(1), ss58(2), ss58(3)],
    );
    const [rewarded, deposit, fresh] = data.returns;
    // A pool can earn alpha while its position loses TAO.
    close(rewarded!.alpha_return, 0.1);
    close(rewarded!.tao_return, -0.45);
    close(rewarded!.usd_return, -0.34);
    close(rewarded!.excess_usd_return, -0.54);
    close(rewarded!.daily_tao_risk!.max_drawdown, -0.45);
    assert.equal(rewarded!.start_alpha, "1000");
    assert.equal(rewarded!.samples_observed, 8);
    assert.deepEqual(rewarded!.reasons, []);
    // Three times the alpha, all of it deposited.
    assert.equal(deposit!.alpha_return, 0);
    assert.equal(deposit!.tao_return, -0.5);
    assert.equal(fresh!.start_alpha, null);
    assert.equal(fresh!.alpha_return, null);
    assert.equal(fresh!.samples_observed, 1);
    assert.ok(fresh!.reasons.includes("empty_or_absent_pool"));

    const [subnet] = data.subnets;
    assert.equal(subnet!.start!.block_number, WEEK[7]!.block_number);
    assert.equal(subnet!.end.block_number, data.observed_block);
    assert.equal(subnet!.alpha_price_return, -0.5);
    close(subnet!.tao_usd_return, 0.2);
    // 1,000 of the 4,000 measured starting alpha earned 10%.
    const held = subnet!.validators!;
    assert.equal(held.validators, 3);
    assert.equal(held.validators_measured, 2);
    close(held.alpha_return, 0.025);
    close(held.median_alpha_return, 0.05);
    close(held.tao_return, -0.4875);
    close(held.alpha_coverage, 10100 / 10600);
  });

  test("an odd count takes its middle return, and nothing measured is null", () => {
    const row = (alpha_return: number | null) => ({
      start_alpha: "10",
      end_alpha: "10",
      alpha_return,
    });
    const odd = aggregateReturns([row(0.3), row(0.1), row(0.2)], null, null);
    assert.equal(odd.median_alpha_return, 0.2);
    assert.equal(odd.tao_return, null);
    const none = aggregateReturns([row(null)], 0.1, 0.1);
    assert.equal(none.alpha_return, null);
    assert.equal(none.median_alpha_return, null);
    assert.equal(none.alpha_coverage, 0);
    assert.equal(aggregateReturns([], 0, 0).alpha_coverage, null);
  });

  test("a window that starts before the registration has no start and no figures", async () => {
    const reused = WEEK.map((row) => ({
      ...row,
      registered_at_block: WEEK[0]!.epoch_block - 100,
    }));
    const data = await read(reused);
    assert.equal(data.subnets[0]!.start, null);
    assert.equal(data.subnets[0]!.alpha_price_return, null);
    assert.equal(data.subnets[0]!.tao_usd_return, null);
    assert.equal(data.subnets[0]!.validators!.tao_return, null);
    assert.equal(data.subnets[0]!.samples_observed, 1);
    for (const row of data.returns) {
      assert.equal(row.alpha_return, null);
      assert.equal(row.start_shares, null);
      assert.equal(row.samples_observed, 1);
      assert.ok(row.reasons.includes("registration_unconfirmed"));
    }
    const gap = await read(WEEK.slice(0, 7));
    assert.equal(gap.subnets[0]!.start, null);
    assert.ok(gap.returns[0]!.reasons.includes("missing_start"));
  });
});

describe("one hotkey across subnets", () => {
  const ends = [WEEK[0]!, WEEK[7]!];
  const at = (netuid: number, over: Partial<DelegationEpoch> = {}) =>
    ends.map((row) => ({ ...row, netuid, ...over }));

  test("reads each window's two ends and says the daily marks were not read", async () => {
    const queries: DelegationQuery[] = [];
    const result = await delegationReturns(
      env(
        [
          ...at(7),
          ...at(8, { rao_per_alpha: "10000", permits: [B] }),
          ...at(9, { pools: null, permits: null }),
          ...at(10, { pools: null, permits: null }),
          ...at(11),
        ],
        queries,
      ),
      { hotkey: ss58(1), window: "7d" },
    );
    assert.deepEqual(queries, [
      { netuid: null, hotkey: ss58(1), days: [0, 7] },
    ]);
    const data = DelegationReturnsArtifactSchema.parse(result.data);
    assert.equal(data.sampling, "window_ends");
    // Subnet 8 kept its price. Ties keep subnet order, the unmeasured last.
    assert.deepEqual(
      data.returns.map((row) => row.netuid),
      [8, 7, 11, 9, 10],
    );
    assert.equal(data.returns[0]!.validator_permit, false);
    assert.equal(data.returns[1]!.validator_permit, true);
    assert.equal(data.returns[3]!.validator_permit, null);
    assert.deepEqual(data.returns[0]!.reasons, ["daily_marks_not_read"]);
    assert.equal(data.returns[0]!.daily_tao_risk, null);
    assert.equal(data.subnets[0]!.validators, null);
    const day = await delegationReturns(env(at(7)), {
      hotkey: ss58(1),
      window: "1d",
    });
    assert.ok(
      day.data!.returns[0]!.reasons.includes("insufficient_daily_marks"),
    );
  });

  test("equal returns on one subnet fall back to the larger pool, then the key", async () => {
    const same = [0, 1].map((day) =>
      epoch(day, [
        [B, "10", "10", "0"],
        [A, "10", "10", "0"],
        [C, "20", "20", "0"],
      ]),
    );
    for (const permits of [
      [A, B, C],
      [B, A, C],
    ]) {
      same[0]!.permits = permits;
      const data = await read(same, { netuid: 7, window: "1d" });
      assert.deepEqual(
        data.returns.map((row) => row.hotkey),
        [ss58(3), ...[ss58(1), ss58(2)].sort()],
      );
    }
  });
});

test("with no subject every subnet's aggregate is the comparison", async () => {
  const queries: DelegationQuery[] = [];
  const result = await delegationReturns(
    env([WEEK[0]!, WEEK[7]!], queries),
    {},
  );
  assert.deepEqual(queries, [{ netuid: null, hotkey: null, days: [0, 7] }]);
  assert.equal(result.data!.count, 0);
  assert.deepEqual(result.data!.returns, []);
  close(result.data!.subnets[0]!.validators!.alpha_return, 0.025);
});

test("bad input is refused, and an unavailable read is a null count", async () => {
  for (const [input, parameter] of [
    [{ netuid: 0 }, "netuid"],
    [{ hotkey: `${ss58(1).slice(0, -1)}1` }, "hotkey"],
  ] as const)
    assert.equal(
      (await delegationReturns({}, input)).error!.parameter,
      parameter,
    );
  for (const source of [{}, env(new Error("down"))]) {
    const result = await delegationReturns(source, { netuid: 7 });
    assert.equal(result.available, false);
    assert.equal(result.data!.count, null);
    assert.deepEqual(result.data!.returns, []);
  }
  const empty = await delegationReturns(env([]), { netuid: 7 });
  assert.equal(empty.available, true);
  assert.equal(empty.data!.count, 0);
  assert.equal(empty.data!.observed_block, null);
});

test("REST, GraphQL and MCP answer the same comparison and refuse the same input", async () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
  const bound = { ...createLocalArtifactEnv(), ...env(WEEK) } as never;
  const rest = async (query: string, source: unknown = bound, method = "GET") =>
    handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/chain/delegation-returns${query}`,
        { method },
      ),
      source as never,
      ctx,
    );
  const served = await rest("?netuid=7");
  assert.equal(served.status, 200);
  const data = ((await served.json()) as Row).data as Row;
  assert.equal(data.count, 3);
  assert.equal((await rest("?netuid=7", bound, "HEAD")).status, 200);
  assert.equal((await rest("?netuid=0")).status, 400);
  assert.equal((await rest("?netuid=7&window=2d")).status, 400);
  const declined = await rest("?netuid=7", createLocalArtifactEnv());
  assert.equal(((await declined.json()) as Row).data.count, null);

  const graphql = async (args: string) => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ delegation_returns${args} { count returns { hotkey tao_return } } }`,
        }),
      }),
      bound,
    );
    return (await res.json()) as Row;
  };
  const picked = (data.returns as Row[]).map(({ hotkey, tao_return }) => ({
    hotkey,
    tao_return,
  }));
  assert.deepEqual((await graphql("(netuid: 7)")).data.delegation_returns, {
    count: 3,
    returns: picked,
  });
  assert.equal(
    (await graphql("(netuid: 0)")).errors[0].extensions.code,
    "BAD_USER_INPUT",
  );

  const mcp = async (args: Row) => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_delegation_returns", arguments: args },
        }),
      }),
      bound,
      ctx,
    );
    return ((await res.json()) as Row).result as Row;
  };
  assert.deepEqual((await mcp({ netuid: 7 })).structuredContent, data);
  const nulled = { netuid: 7, hotkey: null, window: null };
  assert.equal((await mcp(nulled)).structuredContent.count, 3);
  assert.equal((await mcp({ netuid: 0 })).isError, true);
  const malformed = await mcp({ hotkey: "nope" });
  assert.match(malformed.content[0].text, /hotkey/);
  const refused = await mcp({ netuid: 7, window: "2d" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /window/);
});

test("a held read is shared, then asked again after its time, a failure or a null", async () => {
  let clock = 0;
  const answers: unknown[] = ["a", "b", null, "c", new Error("down"), "d"];
  let asked = 0;
  const read = heldRead(
    async () => {
      const answer = answers[asked++];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    10,
    () => clock,
  );
  assert.deepEqual(await Promise.all([read(1), read(1)]), ["a", "a"]);
  assert.equal(await read(2), "b");
  clock = 10;
  assert.equal(await read(1), null);
  assert.equal(await read(1), "c");
  assert.equal(await read(1), "c");
  clock = 20;
  await assert.rejects(read(1));
  assert.equal(await read(1), "d");
  // An answer that outlived its time does not drop the one that replaced it.
  const slow: ((value: null) => void)[] = [];
  const late = heldRead(
    () => new Promise<null>((resolve) => slow.push(resolve)),
    10,
    () => clock,
  );
  const first = late(1);
  clock = 40;
  const second = late(1);
  slow[0]!(null);
  await first;
  assert.equal(late(1), second);
});

test("REST meters the read before the store is asked", async () => {
  const queries: DelegationQuery[] = [];
  const res = await handleRequest(
    new Request(
      "https://api.metagraph.sh/api/v1/chain/delegation-returns?netuid=7",
      { headers: { "cf-connecting-ip": "203.0.113.7" } },
    ),
    {
      ...createLocalArtifactEnv(),
      ...env(WEEK, queries),
      DATA_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(res.status, 429);
  assert.deepEqual(queries, []);
});

test("the store reads whole epochs behind every pass, by registration and permit", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    // Netuid 9 was registered again at block 250, after its last epoch.
    await db.exec(`SET search_path TO state, market;
      INSERT INTO observations VALUES ('hotkey_alpha', 301, now()),
        ('account_subnets', 300, now()), ('subnets', 301, now());
      INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey)
        SELECT n, f, t, f, decode('${A}', 'hex'), decode('${B}', 'hex')
        FROM (VALUES (0,1,NULL),(7,10,NULL),(8,10,NULL),(9,10,250),(9,250,NULL)) v(n,f,t);
      INSERT INTO hyperparams VALUES (1, 'alpha_share_pool_epoch', 'u64', 'storage');
      INSERT INTO hotkey_alpha_epochs
        SELECT n, b, timestamptz '2026-10-01 00:00Z' + d * interval '1 day', b - 2,
          ARRAY[decode('${A}', 'hex'), decode('${B}', 'hex')], ARRAY[1000 + b, 5], ARRAY[15.33, 5]
        FROM (VALUES (0,100,0),(7,100,0),(7,200,1),(7,300,2),(7,301,2.1),(8,200,1),(8,300,2),(9,200,1)) v(n,b,d);
      INSERT INTO subnet_account_epochs
        SELECT netuid, 1, block_number, block_time, epoch_block, ARRAY[decode('${A}', 'hex')], ARRAY[8]
        FROM hotkey_alpha_epochs WHERE block_number IN (200, 300);
      INSERT INTO neuron_registrations
        SELECT 7, u, 10, NULL, decode(k, 'hex'), decode('${C}', 'hex'), 10
        FROM (VALUES (0,'${A}'),(1,'${C}')) v(u,k);
      INSERT INTO metagraph_current
        SELECT 7, 300, now(), 298, 2, 0, 0, ARRAY[true,true], ARRAY[true,false], z, z, z, z, z, z, z, z, z
        FROM (SELECT ARRAY[0,0] AS z) v;
      INSERT INTO pool_samples (netuid, block_number, observed_at, price) VALUES
        (7, 199, '2026-10-01 23:00Z', 1000), (7, 299, '2026-10-02 23:00Z', 1100),
        (8, 299, '2026-10-02 23:00Z', 7);
      INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
        VALUES (1, '2026-10-02 23:30Z', 210, 'wrapped_onchain_median', 3, '[]');`);
    const reader = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    const store = createStateAlphaPoolsStore(reader, reader);
    const one = await store.returns!({
      netuid: 7,
      hotkey: null,
      days: [0, 1, 7],
    });
    assert.equal(one.hotkey, null);
    // Block 301 is past the generation pass, so 300 is the newest whole one.
    assert.deepEqual(
      one.epochs.map((row) => [
        row.days_ago,
        row.block_number,
        row.rao_per_alpha,
      ]),
      [
        [0, 300, "1100"],
        [1, 200, "1000"],
      ],
    );
    assert.deepEqual(one.epochs[0]!.permits, [A]);
    assert.equal(one.epochs[1]!.permits, null);
    assert.deepEqual(one.epochs[0]!.pools, [[A, "1300", "15.33", "8"]]);
    assert.equal(one.epochs[0]!.usd_per_tao, "210");
    assert.equal(one.epochs[1]!.usd_per_tao, null);

    // A hotkey needs no permit. Root and the re-registered 9 have no row, and
    // without shares anywhere there is no epoch to read.
    await db.exec(`INSERT INTO stake_shares
      SELECT decode('${C}', 'hex'), decode('${B}', 'hex'), n, 10, NULL, 5
      FROM (VALUES (7), (8), (9)) v(n)`);
    const key = await store.returns!({
      netuid: null,
      hotkey: ss58(2),
      days: [0, 1],
    });
    assert.equal(key.hotkey, B);
    assert.deepEqual(
      key.epochs.map((row) => [row.netuid, row.days_ago, row.rao_per_alpha]),
      [
        [7, 0, "1100"],
        [7, 1, "1000"],
        [8, 0, "7"],
        [8, 1, null],
      ],
    );
    assert.deepEqual(key.epochs[0]!.pools, [[B, "5", "5", "0"]]);
    const absent = { hotkey: ss58(3), days: [0] };
    assert.deepEqual(
      (await store.returns!({ netuid: null, ...absent })).epochs,
      [],
    );
    const named = await store.returns!({ netuid: 8, ...absent });
    assert.equal(named.epochs[0]!.pools, null);

    // The network's answer is one read for everyone who asks within a minute.
    const network = { netuid: null, hotkey: null, days: [0, 1] };
    const all = await store.returns!(network);
    assert.deepEqual(
      all.epochs.map((row) => [row.netuid, row.days_ago]),
      [
        [7, 0],
        [7, 1],
        [8, 0],
        [8, 1],
      ],
    );
    assert.equal((await store.returns!(network)).epochs, all.epochs);

    // Before every pass has completed once there is nothing to compare at.
    await db.exec("DELETE FROM observations WHERE family = 'subnets'");
    assert.deepEqual(
      (await store.returns!({ netuid: 7, hotkey: null, days: [0] })).epochs,
      [],
    );
    assert.equal(createStateAlphaPoolsStore(reader).returns, undefined);
  } finally {
    await db.close();
  }
});

test("a census read at another block still settles a pool's resets", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    // Two lanes keep an epoch at the block each first read it at. The pools'
    // blocks are 200, 300 and 400. The census has 190, 210, 300 and 390.
    await db.exec(`SET search_path TO state, market;
      INSERT INTO observations VALUES ('hotkey_alpha', 400, now()),
        ('account_subnets', 400, now()), ('subnets', 400, now());
      INSERT INTO subnets (netuid, valid_from, registered_at_block, owner_hotkey, owner_coldkey)
        VALUES (7, 10, 10, decode('${A}', 'hex'), decode('${B}', 'hex'));
      INSERT INTO hyperparams VALUES (1, 'alpha_share_pool_epoch', 'u64', 'storage');
      INSERT INTO hotkey_alpha_epochs
        SELECT 7, b, timestamptz '2026-10-01 00:00Z' + d * interval '1 day', b - 8,
          ARRAY[decode('${A}', 'hex')], ARRAY[1000 + b], ARRAY[1000]
        FROM (VALUES (200, 0), (300, 1), (400, 1.04)) v(b, d);
      INSERT INTO subnet_account_epochs
        SELECT 7, 1, b, now(), b - 5, ARRAY[decode('${A}', 'hex')], ARRAY[g]
        FROM (VALUES (190, 2), (210, 2), (300, 2), (390, 2)) v(b, g);`);
    const reader = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    const read = async () =>
      (
        await createStateAlphaPoolsStore(reader, reader).returns!({
          netuid: 7,
          hotkey: ss58(1),
          days: [0, 1],
        })
      ).epochs.map((row) => [row.block_number, row.pools![0]![3]]);

    // Epoch 392 has no census at or after block 400 yet, so the read ends at
    // the epoch before it. Block 200 lies between two that agree.
    assert.deepEqual(await read(), [
      [300, "2"],
      [200, "2"],
    ]);
    // The pool history is asked for one block, and says when it cannot tell.
    const generationAt = async (block: number) =>
      (await readPoolPerformance(reader, reader, 7, A, block))!.samples[0]!
        .generation;
    assert.equal(await generationAt(400), null);
    assert.equal(await generationAt(200), "2");

    // The next census agrees, so the newest epoch is settled too.
    const census = (block: number, resets: number) =>
      db.exec(`INSERT INTO subnet_account_epochs VALUES (7, 1, ${block}, now(), ${block - 5},
        ARRAY[decode('${A}', 'hex')], ARRAY[${resets}])`);
    await db.exec("UPDATE observations SET block_number = 500");
    await census(420, 2);
    assert.deepEqual((await read())[0], [400, "2"]);
    assert.equal(await generationAt(400), "2");

    // One that differs leaves the reset on either side of the reading.
    await db.exec("DELETE FROM subnet_account_epochs WHERE block_number = 420");
    await census(430, 3);
    assert.deepEqual((await read())[0], [400, null]);

    // A census of the netuid's earlier subnet settles nothing of this one.
    await db.exec("UPDATE subnets SET registered_at_block = 195");
    assert.deepEqual((await read())[1], [200, null]);
  } finally {
    await db.close();
  }
});

test("a subnet with day-long epochs starts at the nearest one, and says how early", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    // Both subnets were read at the same times. The epochs of 19 are 7,200
    // blocks apart and its last one was read eleven hours late. Those of 20
    // are 360 apart, so a reading eleven hours off is a missing one.
    await db.exec(`SET search_path TO state, market;
      INSERT INTO observations VALUES ('hotkey_alpha', 90000, now()),
        ('account_subnets', 90000, now()), ('subnets', 90000, now());
      INSERT INTO subnets (netuid, valid_from, registered_at_block, owner_hotkey, owner_coldkey)
        SELECT n, 10, 10, decode('${A}', 'hex'), decode('${B}', 'hex')
        FROM (VALUES (19), (20)) v(n);
      INSERT INTO hyperparams VALUES (1, 'alpha_share_pool_epoch', 'u64', 'storage');
      INSERT INTO hotkey_alpha_epochs
        SELECT n, b, t::timestamptz, b - 100,
          ARRAY[decode('${A}', 'hex')], ARRAY[1000 + b], ARRAY[1000]
        FROM (VALUES (19, 67600, '2026-10-01 22:30Z'), (19, 74800, '2026-10-02 22:30Z'),
          (19, 82000, '2026-10-04 09:30Z'),
          (20, 74800, '2026-10-02 22:30Z'), (20, 81640, '2026-10-04 08:20Z'),
          (20, 82000, '2026-10-04 09:30Z')) v(n, b, t);
      INSERT INTO subnet_account_epochs
        SELECT netuid, 1, block_number, block_time, epoch_block, ARRAY[decode('${A}', 'hex')], ARRAY[1]
        FROM hotkey_alpha_epochs;`);
    const reader = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    const store = createStateAlphaPoolsStore(reader, reader);
    const ask = (netuid: number) =>
      delegationReturns(
        { ALPHA_POOLS_STORE: store },
        { netuid, hotkey: ss58(1), window: "1d" },
      );
    const nineteen = (await ask(19)).data!;
    assert.equal(nineteen.subnets[0]!.start!.block_number, 74800);
    assert.equal(nineteen.subnets[0]!.start_early_hours, 11);
    close(nineteen.returns[0]!.alpha_return, 83000 / 75800 - 1);
    const twenty = (await ask(20)).data!;
    assert.equal(twenty.subnets[0]!.start, null);
    assert.equal(twenty.subnets[0]!.start_early_hours, null);
    // Each day has its own epoch or none: 74800 does not stand for two.
    const days = await store.returns!({
      netuid: 19,
      hotkey: ss58(1),
      days: [0, 1, 2, 3],
    });
    assert.deepEqual(
      days.epochs.map((row) => [row.days_ago, row.block_number]),
      [
        [0, 82000],
        [1, 74800],
        [2, 67600],
      ],
    );
    // The pool history measures the same start.
    const { windows } = poolPerformance(
      (await readPoolPerformance(reader, reader, 19, A, 82000))!,
      [1],
    );
    assert.equal(windows[0]!.start_block, 74800);
    assert.equal(windows[0]!.start_early_hours, 11);
  } finally {
    await db.close();
  }
});
