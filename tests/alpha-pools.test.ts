// The alpha-pool serving family: the pure builders and their declines, the
// native store seam, the state-schema store's reads, and the REST handlers,
// router and GraphQL/MCP mirrors.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildAlphaPoolHistory,
  buildAlphaPoolHolders,
  buildSubnetAlphaPools,
  loadAlphaPoolHolders,
  loadSubnetAlphaPools,
} from "../src/alpha-pools.ts";
import {
  ALPHA_POOL_HISTORY_CAP,
  ALPHA_POOL_HOLDER_CAP,
  ALPHA_POOL_ROW_CAP,
  selectedAlphaPoolsStore,
  type AlphaPoolHoldersRead,
  type AlphaPoolsRead,
  type AlphaPoolsStore,
} from "../src/alpha-pools-store.ts";
import { createStateAlphaPoolsStore } from "../src/db/state-alpha-pools.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  handleAlphaPoolHistory,
  handleSubnetAlphaPools,
} from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const CAPTURED_MS = 1_764_633_600_000;
const CAPTURED_ISO = new Date(CAPTURED_MS).toISOString();
const HOTKEY_HEX = "01".repeat(32);
const COLDKEY_HEX = "02".repeat(32);
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;
const HOTKEY = ss58(HOTKEY_HEX);
const COLDKEY = ss58(COLDKEY_HEX);

const REGISTRATION = { registered_at_block: 5_000_000, ended_at_block: null };

const POOLS: AlphaPoolsRead = {
  registration: REGISTRATION,
  block_number: 7_200_100,
  epoch_block: 7_200_000,
  captured_ms: CAPTURED_MS,
  pool_count: 2,
  subnet_alpha: "4000",
  rows: [
    { hotkey: HOTKEY, alpha: "3000", shares: "1500", holder_count: 2 },
    { hotkey: COLDKEY, alpha: "1000", shares: "0", holder_count: 0 },
  ],
};

const HOLDERS: AlphaPoolHoldersRead = {
  registration: REGISTRATION,
  block_number: 7_200_100,
  captured_ms: CAPTURED_MS,
  pool: { alpha: "3000", shares: "1500" },
  holder_count: 2,
  rows: [
    {
      coldkey: COLDKEY,
      shares: "1000.5",
      alpha: "2001",
      share_of_pool: 1000.5 / 1500,
      since_block: 7_100_000,
    },
  ],
};

function store(overrides: Partial<AlphaPoolsStore> = {}): AlphaPoolsStore {
  return {
    pools: async () => POOLS,
    holders: async () => HOLDERS,
    history: async (_, __, query) => {
      const limit = query?.limit ?? ALPHA_POOL_HISTORY_CAP;
      return {
        performance: query?.include_performance
          ? {
              registered_at_block: 1,
              samples: [0, 1].map((days_ago) => ({
                days_ago,
                block_number: 7_200_100 - 7200 * days_ago,
                epoch_block: 7_200_000 - 7200 * days_ago,
                captured_at: new Date(
                  CAPTURED_MS - 86_400_000 * days_ago,
                ).toISOString(),
                alpha: days_ago === 0 ? "1100" : "1000",
                shares: "100",
                generation: "0",
                spot_block: null,
                spot_at: null,
                rao_per_alpha: null,
                eth_block: null,
                usd_at: null,
                usd_per_tao: null,
              })),
            }
          : null,
        limit,
        registration: REGISTRATION,
        registrations: [REGISTRATION],
        observed_block: 7_200_120,
        oldest_block: 7_199_740,
        newest_block: 7_200_100,
        points: [
          {
            block_number: 7_200_100,
            epoch_block: 7_200_000,
            captured_ms: CAPTURED_MS,
            alpha: "3000",
            shares: "1500",
          },
          {
            block_number: 7_199_740,
            epoch_block: 7_199_640,
            captured_ms: CAPTURED_MS - 4_320_000,
            alpha: null,
            shares: null,
          },
        ]
          .filter((point) => point.block_number < (query?.before ?? Infinity))
          .slice(0, limit),
      };
    },
    ...overrides,
  };
}

describe("the alpha-pool builders", () => {
  test("no read is the decline: null counts, never zero", () => {
    const pools = buildSubnetAlphaPools(null, 7);
    assert.equal(pools.pool_count, null);
    assert.equal(pools.subnet_alpha, null);
    assert.equal(pools.observed_block, null);
    assert.deepEqual(pools.pools, []);
    const holders = buildAlphaPoolHolders(null, 7, HOTKEY);
    assert.equal(holders.pool, null);
    assert.equal(holders.holder_count, null);
    assert.deepEqual(holders.holders, []);
    const history = buildAlphaPoolHistory(null, 7, HOTKEY);
    assert.equal(history.epoch_count, null);
    assert.deepEqual(history.history, []);
    assert.deepEqual(history.registrations, []);
    for (const card of [pools, holders, history]) {
      assert.equal(card.registered_at_block, null);
      assert.equal(card.registration_ended_at_block, null);
    }
  });

  test("a dissolved subnet's last pools say the subnet is gone", () => {
    const registration = {
      registered_at_block: 5_000_000,
      ended_at_block: 7_200_200,
    };
    const pools = buildSubnetAlphaPools({ ...POOLS, registration }, 7);
    assert.equal(pools.registered_at_block, 5_000_000);
    assert.equal(pools.registration_ended_at_block, 7_200_200);
    const holders = buildAlphaPoolHolders(
      { ...HOLDERS, registration },
      7,
      HOTKEY,
    );
    assert.equal(holders.registration_ended_at_block, 7_200_200);
  });

  test("a capture with no usable time has no captured_at, and an unreadable share no fraction", () => {
    for (const captured_ms of [0, -1, Number.NaN])
      assert.equal(
        buildSubnetAlphaPools({ ...POOLS, captured_ms }, 7).captured_at,
        null,
      );
    const holders = buildAlphaPoolHolders(
      {
        ...HOLDERS,
        rows: [{ ...HOLDERS.rows[0]!, share_of_pool: Number.NaN }],
      },
      7,
      HOTKEY,
    );
    assert.equal((holders.holders as Row[])[0]!.share_of_pool, null);
  });

  test("pools carry alpha per share and their share of the subnet", () => {
    const pools = buildSubnetAlphaPools(POOLS, 7);
    assert.equal(pools.pool_count, 2);
    assert.equal(pools.captured_at, CAPTURED_ISO);
    assert.deepEqual(pools.pools, [
      {
        hotkey: HOTKEY,
        alpha: "3000",
        shares: "1500",
        alpha_per_share: 2,
        share_of_subnet: 0.75,
        holder_count: 2,
      },
      // A pool with alpha and no shares has no per-share value.
      {
        hotkey: COLDKEY,
        alpha: "1000",
        shares: "0",
        alpha_per_share: null,
        share_of_subnet: 0.25,
        holder_count: 0,
      },
    ]);
  });

  test("a subnet whose pools hold no alpha has no share of it", () => {
    const pools = buildSubnetAlphaPools(
      {
        ...POOLS,
        subnet_alpha: "0",
        rows: [{ hotkey: HOTKEY, alpha: "0", shares: "5", holder_count: 1 }],
      },
      7,
    );
    assert.equal((pools.pools as Row[])[0].share_of_subnet, null);
    assert.equal((pools.pools as Row[])[0].alpha_per_share, 0);
  });

  test("holders keep their exact shares beside the pool", () => {
    const holders = buildAlphaPoolHolders(HOLDERS, 7, HOTKEY);
    assert.deepEqual(holders.pool, {
      alpha: "3000",
      shares: "1500",
      alpha_per_share: 2,
    });
    assert.equal(holders.holder_count, 2);
    assert.deepEqual((holders.holders as Row[])[0], {
      coldkey: COLDKEY,
      shares: "1000.5",
      alpha: "2001",
      share_of_pool: 1000.5 / 1500,
      since_block: 7_100_000,
    });
  });

  test("a hotkey with no pool is a measured empty pool, not the decline", () => {
    const holders = buildAlphaPoolHolders(
      { ...HOLDERS, pool: null, holder_count: 0, rows: [] },
      7,
      HOTKEY,
    );
    assert.equal(holders.pool, null);
    assert.equal(holders.holder_count, 0);
  });

  test("history is newest first; an epoch without the pool has null amounts", async () => {
    const history = buildAlphaPoolHistory(
      await store().history(7, HOTKEY),
      7,
      HOTKEY,
    );
    assert.equal(history.epoch_count, 2);
    assert.equal(history.captured_at, CAPTURED_ISO);
    const [newest, older] = history.history as Row[];
    assert.equal(newest.alpha_per_share, 2);
    assert.deepEqual(older, {
      block_number: 7_199_740,
      epoch_block: 7_199_640,
      captured_at: new Date(CAPTURED_MS - 4_320_000).toISOString(),
      alpha: null,
      shares: null,
      alpha_per_share: null,
    });
  });

  test("an observed history with no epoch rows is a measured zero", () => {
    const empty = buildAlphaPoolHistory(
      {
        observed_block: 42,
        oldest_block: null,
        newest_block: null,
        points: [],
        limit: 1,
      },
      7,
      HOTKEY,
    );
    assert.equal(empty.epoch_count, 0);
    assert.equal(empty.next_before, null);
  });
});

describe("selectedAlphaPoolsStore and the loaders", () => {
  test("an absent store is the decline", async () => {
    assert.equal(selectedAlphaPoolsStore({}), null);
    assert.equal(await loadSubnetAlphaPools({}, 7), null);
  });

  test("a bound store answers through the loaders", async () => {
    const env = { ALPHA_POOLS_STORE: store() };
    assert.deepEqual(await loadSubnetAlphaPools(env, 7), POOLS);
    assert.deepEqual(await loadAlphaPoolHolders(env, 7, HOTKEY), HOLDERS);
  });

  test("a failed read is the decline, not a thrown request", async () => {
    const env = {
      ALPHA_POOLS_STORE: store({
        pools: async () => {
          throw new Error("pg down");
        },
      }),
    };
    assert.equal(await loadSubnetAlphaPools(env, 7), null);
  });

  test("a misshapen store is a configuration error", () => {
    for (const bad of [null, {}, { pools() {}, holders() {} }]) {
      assert.throws(
        () => selectedAlphaPoolsStore({ ALPHA_POOLS_STORE: bad }),
        /Invalid native alpha pools store/,
      );
    }
  });
});

describe("createStateAlphaPoolsStore", () => {
  function fakeState(
    families: string[],
    answer: (text: string, values?: unknown[]) => Row[],
  ) {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    return {
      calls,
      query: async <T>(text: string, values?: unknown[]) => {
        calls.push({ text, values });
        if (text.startsWith("SELECT r.registered_at_block"))
          return [REGISTRATION] as T[];
        if (text.includes("FROM observations o"))
          return families.includes("hotkey_alpha")
            ? ([{ observed: "7200120", oldest: null, newest: null }] as T[])
            : [];
        if (text.includes("FROM observations"))
          return families
            .filter((family) => (values![0] as string[]).includes(family))
            .map((family) => ({ family })) as T[];
        return answer(text, values) as T[];
      },
    };
  }
  const BOTH = ["stake_shares", "hotkey_alpha"];

  test("before both stake families are observed every read is null", async () => {
    const state = fakeState(["hotkey_alpha"], () => []);
    const pools = createStateAlphaPoolsStore(state);
    assert.equal(await pools.pools(7), null);
    assert.equal(await pools.holders(7, HOTKEY), null);
    // History rests on the hotkey-alpha family alone.
    assert.deepEqual((await pools.history(7, HOTKEY))?.points, []);
    assert.ok(state.calls.every((call) => !/stake_shares s/.test(call.text)));
  });

  test("the leaderboard is one bounded read of the newest epoch row", async () => {
    const state = fakeState(BOTH, () => [
      {
        block: "7200100",
        epoch: "7200000",
        captured: String(CAPTURED_MS),
        pool_count: "2",
        subnet_alpha: "4000",
        hotkey: HOTKEY_HEX,
        alpha: "3000",
        shares: "1500",
        holders: "2",
      },
    ]);
    const read = await createStateAlphaPoolsStore(state).pools(7);
    assert.deepEqual(read, {
      registration: REGISTRATION,
      block_number: 7_200_100,
      epoch_block: 7_200_000,
      captured_ms: CAPTURED_MS,
      pool_count: 2,
      subnet_alpha: "4000",
      rows: [
        { hotkey: HOTKEY, alpha: "3000", shares: "1500", holder_count: 2 },
      ],
    });
    const select = state.calls[1]!;
    assert.deepEqual(select.values, [7, 7, 7]);
    assert.match(select.text, /ORDER BY block_number DESC LIMIT 1\)/);
    assert.match(select.text, new RegExp(`LIMIT ${ALPHA_POOL_ROW_CAP}\\)`));
    assert.match(select.text, /s\.valid_to IS NULL/);
  });

  test("a subnet with no epoch row is null; an epoch row with no pools is a measured zero", async () => {
    const none = createStateAlphaPoolsStore(fakeState(BOTH, () => []));
    assert.equal(await none.pools(7), null);
    const empty = createStateAlphaPoolsStore(
      fakeState(BOTH, () => [
        {
          block: "7200100",
          epoch: "7200000",
          captured: String(CAPTURED_MS),
          pool_count: null,
          subnet_alpha: null,
          hotkey: null,
          alpha: null,
          shares: null,
          holders: null,
        },
      ]),
    );
    const read = await empty.pools(7);
    assert.equal(read!.pool_count, 0);
    assert.equal(read!.subnet_alpha, "0");
    assert.deepEqual(read!.rows, []);
  });

  test("holders are priced against the pool in the read, keys as SS58", async () => {
    const state = fakeState(BOTH, (text) =>
      text.includes("array_position")
        ? [
            {
              block: "7200100",
              captured: String(CAPTURED_MS),
              alpha: "3000",
              shares: "1500",
            },
          ]
        : [
            {
              coldkey: COLDKEY_HEX,
              shares: "1000.5",
              alpha: "2001",
              share_of_pool: 1000.5 / 1500,
              since: "7100000",
              holder_count: "2",
            },
          ],
    );
    const read = await createStateAlphaPoolsStore(state).holders(7, HOTKEY);
    assert.deepEqual(read, HOLDERS);
    const holders = state.calls[3]!;
    assert.deepEqual(holders.values, ["3000", "1500", "1500", HOTKEY_HEX, 7]);
    assert.match(holders.text, /s\.valid_to IS NULL/);
    assert.match(
      holders.text,
      new RegExp(`LIMIT ${ALPHA_POOL_HOLDER_CAP}\\) h ORDER BY`),
    );
  });

  test("a hotkey the newest epoch row does not hold has no pool and no holder read", async () => {
    const state = fakeState(BOTH, () => [
      {
        block: "7200100",
        captured: String(CAPTURED_MS),
        alpha: null,
        shares: null,
      },
    ]);
    const read = await createStateAlphaPoolsStore(state).holders(7, HOTKEY);
    assert.deepEqual(read, {
      registration: REGISTRATION,
      block_number: 7_200_100,
      captured_ms: CAPTURED_MS,
      pool: null,
      holder_count: 0,
      rows: [],
    });
    assert.equal(state.calls.length, 3);
  });

  test("history reads only the hotkey's element of each bounded epoch row", async () => {
    const state = fakeState(["hotkey_alpha"], () => [
      {
        block: "7200100",
        epoch: "7200000",
        captured: String(CAPTURED_MS),
        alpha: "3000",
        shares: "1500",
      },
    ]);
    const { points } = (await createStateAlphaPoolsStore(state).history(
      7,
      HOTKEY,
    ))!;
    assert.deepEqual(points, [
      {
        block_number: 7_200_100,
        epoch_block: 7_200_000,
        captured_ms: CAPTURED_MS,
        alpha: "3000",
        shares: "1500",
      },
    ]);
    const select = state.calls[2]!;
    assert.deepEqual(select.values, [
      HOTKEY_HEX,
      7,
      5_000_000,
      7_200_120,
      ALPHA_POOL_HISTORY_CAP,
    ]);
    assert.match(select.text, /array_position\(hotkeys, decode\(\?, 'hex'\)\)/);
    assert.match(select.text, /block_number <= \?::bigint .*LIMIT \?\)/);
  });

  test("a hotkey with no pool row is null, and history waits on the hotkey-alpha family", async () => {
    const none = createStateAlphaPoolsStore(fakeState(BOTH, () => []));
    assert.equal(await none.holders(7, HOTKEY), null);
    const unobserved = createStateAlphaPoolsStore(fakeState([], () => []));
    assert.equal(await unobserved.history(7, HOTKEY), null);
  });

  test("a netuid outside u16 or a malformed hotkey is refused before any read", async () => {
    const state = fakeState(BOTH, () => []);
    const pools = createStateAlphaPoolsStore(state);
    for (const netuid of [-1, 65536, 1.5, Number.NaN])
      await assert.rejects(
        pools.pools(netuid),
        /Invalid native alpha pool subnet/,
      );
    await assert.rejects(
      pools.holders(7, "not-an-address"),
      /Invalid native alpha pool hotkey/,
    );
    await assert.rejects(
      pools.history(7, "not-an-address"),
      /Invalid native alpha pool hotkey/,
    );
    for (const limit of [0, -1, 1.5, ALPHA_POOL_HISTORY_CAP + 1])
      await assert.rejects(pools.history(7, HOTKEY, { limit }), /limit/);
    for (const before of [-1, 1.5, Infinity])
      await assert.rejects(pools.history(7, HOTKEY, { before }), /block/);
    assert.equal(state.calls.length, 0);
  });
});

describe("the REST handlers and router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetAlphaPools(
      new Request("https://api.metagraph.sh/api/v1/subnets/7/alpha-pools"),
      {} as unknown as Env,
      7,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).pool_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/7/alpha-pools.json",
    );
  });

  test("pool history spends the data budget before any store reads", async () => {
    let allow = false;
    let reads = 0;
    const keys: string[] = [];
    const env = {
      ALPHA_POOLS_STORE: store({
        history: async (_netuid, _key, query) => {
          reads++;
          assert.equal(query?.include_performance, true);
          return null;
        },
      }),
      DATA_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: allow };
        },
      },
    };
    const request = () =>
      handleRequest(
        new Request(
          `https://api.metagraph.sh/api/v1/subnets/7/alpha-pools/${HOTKEY}/history?include_performance=true`,
          { headers: { "cf-connecting-ip": "203.0.113.9" } },
        ),
        env as unknown as Env,
        ctx,
      );
    const refused = await request();
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as Row;
    assert.equal((body.error as Row).code, "data_rate_limited");
    assert.equal(reads, 0);
    allow = true;
    assert.equal((await request()).status, 200);
    assert.equal(reads, 1);
    assert.deepEqual(keys, ["data:203.0.113.9", "data:203.0.113.9"]);
  });

  test("a bound store serves the history", async () => {
    const res = await handleAlphaPoolHistory(
      new Request(
        `https://api.metagraph.sh/api/v1/subnets/7/alpha-pools/${HOTKEY}/history`,
      ),
      { ALPHA_POOLS_STORE: store() } as unknown as Env,
      7,
      HOTKEY,
    );
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.epoch_count, 2);
    assert.equal(data.hotkey, HOTKEY);
  });

  test("the router dispatches each path, and the holders and history apart", async () => {
    const get = async (path: string) => {
      const res = await handleRequest(
        new Request(`https://api.metagraph.sh${path}`),
        { ALPHA_POOLS_STORE: store() } as unknown as Env,
        ctx,
      );
      return { status: res.status, body: (await res.json()) as Row };
    };
    const pools = await get("/api/v1/subnets/7/alpha-pools");
    assert.equal(pools.status, 200);
    assert.equal((pools.body.data as Row).pool_count, 2);
    const holders = await get(`/api/v1/subnets/7/alpha-pools/${HOTKEY}`);
    assert.equal((holders.body.data as Row).holder_count, 2);
    const history = await get(
      `/api/v1/subnets/7/alpha-pools/${HOTKEY}/history`,
    );
    assert.equal((history.body.data as Row).epoch_count, 2);
    const path = `/api/v1/subnets/7/alpha-pools/${HOTKEY}/history`;
    const perf = (await get(`${path}?include_performance=true`)).body
      .data as Row;
    const windows = (perf.performance as Row).windows as Row[];
    assert.equal(windows[0]!.alpha_return, 0.1);
    assert.equal(
      (
        await handleAlphaPoolHistory(
          new Request(`https://api.metagraph.sh${path}?include_performance=x`),
          {} as unknown as Env,
          7,
          HOTKEY,
        )
      ).status,
      400,
    );
    const first = (await get(`${path}?limit=1`)).body.data as Row;
    assert.equal(first.epoch_count, 1);
    assert.equal(first.next_before, 7_200_100);
    const last = (await get(`${path}?before=${first.next_before}`)).body
      .data as Row;
    assert.equal(last.epoch_count, 1);
    assert.equal(last.next_before, null);
    for (const param of ["limit=241", "limit=0", "before=-1", "before=x"])
      assert.equal((await get(`${path}?${param}`)).status, 400);
  });

  test("a hotkey with a bad checksum is a 400, not an empty pool", async () => {
    const bad = `${HOTKEY.slice(0, -1)}${HOTKEY.endsWith("a") ? "b" : "a"}`;
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/subnets/7/alpha-pools/${bad}`,
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("testnet has no variant (the stake state has no network column)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/7/alpha-pools",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("the leaderboard still rejects query parameters", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/7/alpha-pools?limit=5",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});

describe("the GraphQL and MCP mirrors", () => {
  const boundEnv = () => ({
    ...createLocalArtifactEnv(),
    ALPHA_POOLS_STORE: store(),
  });

  test("subnet_alpha_pools and alpha_pool_holders resolve the decline and a reading", async () => {
    const query = `{ subnet_alpha_pools(netuid: 7) { pool_count pools { hotkey alpha_per_share } } alpha_pool_holders(netuid: 7, hotkey: "${HOTKEY}") { holder_count holders { coldkey shares } } }`;
    const run = async (env: unknown) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
        env as Env,
      );
      return (await res.json()) as Row;
    };
    const declined = await run({});
    assert.equal(declined.errors, undefined);
    assert.deepEqual(declined.data, {
      subnet_alpha_pools: { pool_count: null, pools: [] },
      alpha_pool_holders: { holder_count: null, holders: [] },
    });
    const served = (await run(boundEnv())).data as Row;
    assert.deepEqual(served.subnet_alpha_pools, {
      pool_count: 2,
      pools: [
        { hotkey: HOTKEY, alpha_per_share: 2 },
        { hotkey: COLDKEY, alpha_per_share: null },
      ],
    });
    assert.deepEqual(served.alpha_pool_holders, {
      holder_count: 2,
      holders: [{ coldkey: COLDKEY, shares: "1000.5" }],
    });
  });

  test("alpha_pool_history resolves the reading, and a malformed hotkey is bad input", async () => {
    const run = async (query: string) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
        boundEnv() as unknown as Env,
      );
      return (await res.json()) as Row;
    };
    const served = await run(
      `{ alpha_pool_history(netuid: 7, hotkey: "${HOTKEY}") { epoch_count history { epoch_block alpha_per_share } } }`,
    );
    assert.equal(served.errors, undefined);
    assert.deepEqual((served.data as Row).alpha_pool_history, {
      epoch_count: 2,
      history: [
        { epoch_block: 7_200_000, alpha_per_share: 2 },
        { epoch_block: 7_199_640, alpha_per_share: null },
      ],
    });
    const metrics = await run(
      `{ alpha_pool_history(netuid: 7, hotkey: "${HOTKEY}", include_performance: true) { performance { windows { alpha_return } } } }`,
    );
    assert.equal(metrics.errors, undefined);
    const result = (metrics.data as Row).alpha_pool_history as Row;
    const windows = (result.performance as Row).windows as Row[];
    assert.equal(windows[0]!.alpha_return, 0.1);
    const paged = await run(
      `{ alpha_pool_history(netuid: 7, hotkey: "${HOTKEY}", limit: 1, before: 7200100) { oldest_block newest_block observed_block next_before history { block_number } } }`,
    );
    assert.deepEqual((paged.data as Row).alpha_pool_history, {
      oldest_block: 7_199_740,
      newest_block: 7_200_100,
      observed_block: 7_200_120,
      next_before: null,
      history: [{ block_number: 7_199_740 }],
    });
    for (const field of ["alpha_pool_holders", "alpha_pool_history"]) {
      const refused = await run(
        `{ ${field}(netuid: 7, hotkey: "not-an-address") { __typename } }`,
      );
      const [error] = refused.errors as Row[];
      assert.equal((error!.extensions as Row).code, "BAD_USER_INPUT", field);
    }
  });

  test("REST, GraphQL and MCP each read the registration asked for", async () => {
    const asked: unknown[] = [];
    const env = {
      ...boundEnv(),
      ALPHA_POOLS_STORE: store({
        history: async (_netuid, _key, query) => {
          asked.push(query?.registration);
          return null;
        },
      }),
    } as never;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
    const post = (path: string, body: unknown) =>
      new Request(`https://api.metagraph.sh${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const path = `/api/v1/subnets/7/alpha-pools/${HOTKEY}/history`;
    const get = (query: string) =>
      handleRequest(
        new Request(`https://api.metagraph.sh${path}?${query}`),
        env,
        ctx,
      );
    assert.equal((await get("registration=100")).status, 200);
    assert.equal((await get("registration=x")).status, 400);
    await handleGraphQLRequest(
      post("/api/v1/graphql", {
        query: `{ alpha_pool_history(netuid: 7, hotkey: "${HOTKEY}", registration: 100) { registrations { ended_at_block } } }`,
      }),
      env,
    );
    await handleMcpRequest(
      post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_alpha_pool_history",
          arguments: { netuid: 7, hotkey: HOTKEY, registration: 100 },
        },
      }),
      env,
      ctx,
    );
    assert.deepEqual(asked, [100, 100, 100]);
  });

  test("get_alpha_pool_history answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_alpha_pool_history",
            arguments: {
              netuid: 7,
              hotkey: HOTKEY,
              limit: 1,
              before: 7200120,
              include_performance: true,
            },
          },
        }),
      }),
      boundEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.epoch_count, 1);
    const windows = (data.performance as Row).windows as Row[];
    assert.equal(windows[0]!.alpha_return, 0.1);
    assert.equal(data.next_before, 7_200_100);
    assert.equal((data.history as Row[])[0].alpha_per_share, 2);
  });
});
