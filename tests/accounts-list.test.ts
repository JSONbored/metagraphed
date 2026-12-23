import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  readAccountsListPage,
  buildAccountsList as buildAccountsListRaw,
  hasLegacyAccountsListCapital,
  loadAccountsList,
  ACCOUNTS_LIST_SORTS,
  DEFAULT_ACCOUNTS_LIST_SORT,
  ACCOUNTS_LIST_LIMIT_DEFAULT,
  ACCOUNTS_LIST_LIMIT_MAX,
} from "../src/accounts-list.ts";
import { handleRequest } from "../workers/api.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { AccountsListArtifactSchema } from "../schemas-src/routes/accounts-list.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { parseJsonBody, type Row } from "./row-type.ts";

// Includes legacy stake_tao to prove voting weight cannot establish capital.
const ROW = {
  netuid: 1,
  uid: 0,
  hotkey: "5Hk1",
  coldkey: "5Co1",
  validator_permit: 1,
  emission_tao: 22.1,
  stake_tao: 1000.5,
  block_number: 8454388,
  captured_at: 1750000000000,
};

const ctx = { waitUntil: (p: Promise<unknown>) => p };

// Unit prices isolate membership grouping and independent emission summation.
// Non-unit and unknown prices are covered separately below.
const ACCUMULATION_PRICES: Map<number, number | null> = new Map(
  Array.from({ length: 300 }, (_, netuid) => [netuid, 1]),
);

function buildAccountsList(
  rows: unknown,
  options?: Partial<Parameters<typeof buildAccountsListRaw>[1]>,
) {
  return buildAccountsListRaw(rows as Array<Record<string, unknown>>, {
    priceByNetuid: ACCUMULATION_PRICES,
    ...options,
  });
}

describe("buildAccountsList", () => {
  test("groups accounts across subnets, including non-validator (miner) rows", () => {
    const data = buildAccountsList(
      [
        {
          ...ROW,
          netuid: 1,
          uid: 2,
          hotkey: "hk-a",
          coldkey: "ck-a",
          validator_permit: 1,
          stake_tao: "100.1234567891",
          emission_tao: 5,
          block_number: "10",
          captured_at: 1750000000000,
        },
        {
          ...ROW,
          netuid: 2,
          uid: 1,
          hotkey: "hk-a",
          coldkey: "ck-a2",
          validator_permit: 0,
          stake_tao: 50,
          emission_tao: 9,
          block_number: 11,
          captured_at: 1750000001000,
        },
        {
          ...ROW,
          netuid: 5,
          uid: 3,
          hotkey: "hk-a",
          coldkey: "ck-a",
          validator_permit: 1,
          stake_tao: 1,
          emission_tao: 2,
          block_number: 12,
          captured_at: 1750000001000,
        },
        {
          ...ROW,
          netuid: 3,
          uid: 0,
          hotkey: "hk-b",
          coldkey: "ck-b",
          validator_permit: 0,
          stake_tao: 500,
          emission_tao: 1,
          block_number: 9,
          captured_at: 1740000000000,
        },
        { ...ROW, netuid: 4, uid: 0, hotkey: null },
      ],
      { sort: "subnet_count", limit: 1 },
    );

    assert.equal(data.sort, "subnet_count");
    assert.equal(data.limit, 1);
    assert.equal(data.account_count, 2);
    assert.equal(data.accounts.length, 1);
    assert.equal(data.captured_at, new Date(1750000001000).toISOString());
    assert.equal(data.block_number, 12);
    const top = data.accounts[0];
    assert.equal(top.hotkey, "hk-a");
    assert.equal(top.coldkey, "ck-a");
    assert.equal(top.coldkey_count, 2);
    assert.equal(top.subnet_count, 3);
    assert.equal(top.uid_count, 3);
    assert.equal(top.validator_count, 2);
    assert.equal(top.miner_count, 1);
    assert.equal(top.total_stake_tao, null);
    assert.equal(top.stake_dominance, null);
    assert.equal(top.total_emission_tao, 16);
    assert.equal(top.latest_captured_at, new Date(1750000001000).toISOString());
    assert.equal(top.latest_block_number, 12);
    assert.deepEqual(
      top.subnets.map((s) => [s.netuid, s.uid]),
      [
        [1, 2],
        [2, 1],
        [5, 3],
      ],
    );
    assert.ok(top.subnets.every((subnet) => subnet.stake_alpha === null));
  });

  test("is cold-safe and normalizes direct-call options", () => {
    const empty = buildAccountsList(null, { sort: "bogus", limit: "bogus" });
    assert.equal(empty.sort, DEFAULT_ACCOUNTS_LIST_SORT);
    assert.equal(empty.limit, ACCOUNTS_LIST_LIMIT_DEFAULT);
    assert.equal(empty.account_count, 0);
    assert.deepEqual(empty.accounts, []);
    assert.equal(empty.captured_at, null);
    assert.equal(empty.block_number, null);

    // An explicit limit of 0 yields an EMPTY leaderboard (not bumped up to
    // one row) — mirrors buildGlobalValidators' floor-at-0 clamp.
    const clamped = buildAccountsList(
      [{ ...ROW, netuid: 7, uid: 0, hotkey: "hk-a" }],
      { limit: 0 },
    );
    assert.equal(clamped.limit, 0);
    assert.equal(clamped.account_count, 1);
    assert.equal(clamped.accounts.length, 0);

    // limit above the max clamps down to the max.
    const overMax = buildAccountsList(
      [{ ...ROW, netuid: 7, uid: 0, hotkey: "hk-a" }],
      { limit: 1000 },
    );
    assert.equal(overMax.limit, ACCOUNTS_LIST_LIMIT_MAX);
  });

  test("an unsupported sort falls back to the default", () => {
    const data = buildAccountsList([ROW], { sort: "not-a-real-sort" });
    // The default is a stake sort, which with no stake read ranks by
    // emission and names the default it could not honour.
    assert.equal(data.sort, "total_emission");
    assert.match(
      data.sort_unavailable_reason ?? "",
      new RegExp(`^${DEFAULT_ACCOUNTS_LIST_SORT} needs`),
    );
  });

  test("skips malformed rows (missing hotkey/netuid/uid), not a throw", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: null },
      { ...ROW, hotkey: "" },
      { ...ROW, netuid: null },
      { ...ROW, uid: null },
      { ...ROW, netuid: -1 },
    ]);
    assert.equal(data.account_count, 0);
  });

  test("does not price positive voting weights or derive network capital shares", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: "hk-a", netuid: 1, uid: 0, stake_tao: 300 },
      { ...ROW, hotkey: "hk-b", netuid: 1, uid: 1, stake_tao: 100 },
    ]);
    const a = data.accounts.find((e) => e.hotkey === "hk-a")!;
    const b = data.accounts.find((e) => e.hotkey === "hk-b")!;
    assert.equal(a.total_stake_tao, null);
    assert.equal(b.total_stake_tao, null);
    assert.equal(a.stake_dominance, null);
    assert.equal(b.stake_dominance, null);
    assert.equal(a.total_emission_tao, ROW.emission_tao);
    assert.equal(b.total_emission_tao, ROW.emission_tao);
  });

  test("zero voting weights do not establish zero holdings or dominance", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: "hk-a", stake_tao: 0 },
      { ...ROW, hotkey: "hk-b", netuid: 2, stake_tao: 0 },
    ]);
    for (const entry of data.accounts) {
      assert.equal(entry.total_stake_tao, null);
      assert.equal(entry.stake_dominance, null);
      assert.equal(entry.subnets[0].stake_alpha, null);
    }
  });

  test("selects the first ten memberships by netuid before capping, independently of weight and emission", () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      ...ROW,
      hotkey: "hk-a",
      netuid: 14 - i,
      uid: 0,
      stake_tao: 15 - i,
      emission_tao: 15 - i,
    }));
    const data = buildAccountsList(rows);
    assert.equal(data.accounts[0].subnet_count, 15);
    assert.equal(data.accounts[0].subnets.length, 10);
    assert.deepEqual(
      data.accounts[0].subnets.map((subnet) => subnet.netuid),
      Array.from({ length: 10 }, (_, i) => i),
    );
  });

  test("reports a null block_number as null, not a fabricated 0", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: "hk-a", block_number: null },
    ]);
    assert.equal(data.accounts[0].latest_block_number, null);
  });

  test("a missing/blank/negative netuid or uid is skipped, not coerced to 0", () => {
    for (const overrides of [
      { netuid: "" },
      { netuid: "bad" },
      { uid: "" },
      { uid: -1 },
    ]) {
      const data = buildAccountsList([
        { ...ROW, hotkey: "hk-a", ...overrides },
      ]);
      assert.equal(data.account_count, 0, JSON.stringify(overrides));
    }
  });

  test("a row with no coldkey (null/non-string) still aggregates, with coldkey null", () => {
    const data = buildAccountsList([{ ...ROW, hotkey: "hk-a", coldkey: null }]);
    assert.equal(data.accounts[0].coldkey, null);
    assert.equal(data.accounts[0].coldkey_count, 0);
  });

  test("an invalid captured_at (null, 0, negative, non-finite) never sets latest timestamps", () => {
    for (const captured_at of [null, 0, -5, "not-a-number"]) {
      const data = buildAccountsList([{ ...ROW, hotkey: "hk-a", captured_at }]);
      assert.equal(
        data.accounts[0].latest_captured_at,
        null,
        JSON.stringify(captured_at),
      );
      assert.equal(data.captured_at, null, JSON.stringify(captured_at));
    }
  });

  test("a captured_at outside the Date-representable range degrades to null", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: "hk-a", captured_at: 8.7e15 },
    ]);
    assert.equal(data.accounts[0].latest_captured_at, null);
    assert.equal(data.captured_at, null);
  });

  test("invalid weight stays unavailable while invalid emission retains zero normalization", () => {
    for (const stake_tao of [null, -5, "not-a-number"]) {
      const data = buildAccountsList([
        { ...ROW, hotkey: "hk-a", stake_tao, emission_tao: "not-a-number" },
      ]);
      assert.equal(data.accounts[0].total_stake_tao, null);
      assert.equal(data.accounts[0].subnets[0].stake_alpha, null);
      assert.equal(data.accounts[0].total_emission_tao, 0);
    }
  });

  test("the primary coldkey ties break alphabetically", () => {
    const data = buildAccountsList([
      { ...ROW, hotkey: "hk-a", netuid: 1, uid: 0, coldkey: "ck-z" },
      { ...ROW, hotkey: "hk-a", netuid: 2, uid: 0, coldkey: "ck-a" },
    ]);
    assert.equal(data.accounts[0].coldkey, "ck-a");
    assert.equal(data.accounts[0].coldkey_count, 2);
  });

  test("legacy financial sorts select by hotkey before the page limit", () => {
    for (const sort of ["total_stake", "stake_dominance"]) {
      const data = buildAccountsList(
        [
          { ...ROW, hotkey: "hk-z", stake_tao: 900 },
          { ...ROW, hotkey: "hk-a", netuid: 2, stake_tao: 0 },
        ],
        { sort, limit: 1 },
      );
      // No stake read: voting weight never stands in for it, so the page
      // ranks by emission (equal here) and says which sort it could not honour.
      assert.equal(data.sort, "total_emission");
      assert.match(data.sort_unavailable_reason ?? "", new RegExp(`^${sort} `));
      assert.equal(data.account_count, 2);
      assert.deepEqual(
        data.accounts.map((entry) => entry.hotkey),
        ["hk-a"],
      );
    }
  });

  test("uses deterministic hotkey tie-breakers when sort values are equal", () => {
    const data = buildAccountsList(
      [
        { ...ROW, hotkey: "hk-z", netuid: 1, uid: 0, stake_tao: 100 },
        { ...ROW, hotkey: "hk-a", netuid: 2, uid: 0, stake_tao: 100 },
      ],
      { sort: "total_stake" },
    );
    assert.deepEqual(
      data.accounts.map((e) => e.hotkey),
      ["hk-a", "hk-z"],
    );
  });

  test("orders memberships by netuid regardless of weight and emission", () => {
    const data = buildAccountsList([
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 5,
        uid: 0,
        stake_tao: 1,
        emission_tao: 1,
      },
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 1,
        uid: 0,
        stake_tao: 5,
        emission_tao: 1,
      },
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 2,
        uid: 0,
        stake_tao: 5,
        emission_tao: 2,
      },
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 4,
        uid: 1,
        stake_tao: 5,
        emission_tao: 2,
      },
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 3,
        uid: 0,
        stake_tao: 5,
        emission_tao: 2,
      },
    ]);
    assert.deepEqual(
      data.accounts[0].subnets.map((s) => [s.netuid, s.uid]),
      [
        [1, 0],
        [2, 0],
        [3, 0],
        [4, 1],
        [5, 0],
      ],
    );
  });

  test("orders repeated netuid memberships by uid regardless of weight and emission", () => {
    const data = buildAccountsList([
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 9,
        uid: 3,
        stake_tao: 500,
        emission_tao: 100,
      },
      {
        ...ROW,
        hotkey: "hk-a",
        netuid: 9,
        uid: 1,
        stake_tao: 5,
        emission_tao: 1,
      },
    ]);
    assert.deepEqual(
      data.accounts[0].subnets.map((s) => s.uid),
      [1, 3],
    );
  });

  test("retains every sort input and its independent ordering", () => {
    const expected = {
      total_stake: ["hk-a", "hk-b"],
      total_emission: ["hk-b", "hk-a"],
      subnet_count: ["hk-b", "hk-a"],
      uid_count: ["hk-b", "hk-a"],
      validator_count: ["hk-b", "hk-a"],
      stake_dominance: ["hk-a", "hk-b"],
      last_active: ["hk-b", "hk-a"],
    };
    assert.deepEqual(Object.keys(expected), ACCOUNTS_LIST_SORTS);
    for (const [sort, hotkeys] of Object.entries(expected)) {
      const data = buildAccountsList(
        [
          {
            ...ROW,
            hotkey: "hk-a",
            stake_tao: 10,
            emission_tao: 1,
            validator_permit: 0,
          },
          {
            ...ROW,
            hotkey: "hk-b",
            netuid: 2,
            stake_tao: 5,
            emission_tao: 5,
            block_number: ROW.block_number + 1,
          },
          { ...ROW, hotkey: "hk-b", netuid: 3, emission_tao: 0 },
        ],
        // The stake sorts rank by the stake read's own totals.
        {
          sort,
          capital: {
            byColdkey: new Map(),
            networkTao: 100,
            capturedAt: Date.parse("2026-01-01T00:00:00Z"),
            totals: new Map([
              ["hk-a", 10],
              ["hk-b", 5],
            ]),
          },
        },
      );
      assert.equal(data.sort, sort, sort);
      assert.equal(data.sort_unavailable_reason, undefined, sort);
      assert.deepEqual(
        data.accounts.map((entry) => entry.hotkey),
        hotkeys,
        sort,
      );
    }
  });
});

describe("loadAccountsList", () => {
  test("reads every hotkey (no validator_permit filter) and shapes it", async () => {
    let captured: { sql: string; params: unknown[] } | undefined;
    const runner = async (sql: string, params: unknown[]) => {
      // #9051: the loader now also issues a subnet_snapshots price read --
      // answer it separately so the assertions below still pin the neurons
      // query rather than whichever read happened to land last.
      if (sql.includes("subnet_snapshots")) {
        return [
          { netuid: 1, alpha_price_tao: 1 },
          { netuid: 2, alpha_price_tao: 1 },
        ];
      }
      captured = { sql, params };
      return [
        { ...ROW, hotkey: "hk-a", validator_permit: 0 },
        { ...ROW, hotkey: "hk-b", netuid: 2, validator_permit: 1 },
      ];
    };
    const data = await loadAccountsList(runner, { sort: "total_stake" });
    assert.match(captured!.sql, /FROM neurons/);
    // Spelling-agnostic on purpose. This asserts the leaderboard covers EVERY
    // registered hotkey, so it has to keep failing if a permit filter comes
    // back -- and #9802 changed the portable spelling to `= TRUE`, which a
    // `= 1` pattern would no longer see. A negative assertion pinned to one
    // spelling stops testing anything the moment the other is used.
    assert.doesNotMatch(captured!.sql, /validator_permit\s*=/i);
    assert.match(captured!.sql, /WHERE hotkey IS NOT NULL/);
    assert.doesNotMatch(captured!.sql, /stake_tao/);
    assert.match(captured!.sql, /ORDER BY hotkey ASC, netuid ASC, uid ASC/);
    assert.deepEqual(captured!.params, []);
    assert.equal(data.account_count, 2);
  });

  test("a cold store yields a schema-stable empty leaderboard", async () => {
    const data = await loadAccountsList(async () => []);
    assert.equal(data.account_count, 0);
    assert.deepEqual(data.accounts, []);
  });

  test("a non-array store result degrades to an empty leaderboard", async () => {
    const data = await loadAccountsList(
      async () => null as unknown as Record<string, unknown>[],
    );
    assert.equal(data.account_count, 0);
  });
});

// Stub METAGRAPH_HEALTH_DB whose .all() returns the given rows and records the SQL.
function accountsListEnv(rows: Row[], captured: Row = {}) {
  return {
    ...createLocalArtifactEnv(),
    METAGRAPH_HEALTH_DB: {
      prepare(sql: string) {
        captured.sql = sql;
        return {
          bind(...params: unknown[]) {
            captured.params = params;
            return { all: () => Promise.resolve({ results: rows }) };
          },
        };
      },
    },
  };
}

describe("GET /api/v1/accounts via the Worker", () => {
  test("is schema-stable when the store is cold (never 404)", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/accounts"),
      accountsListEnv([]) as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(AccountsListArtifactSchema),
    );
    assert.equal(body.data.account_count, 0);
  });

  test("rejects an unsupported ?sort with 400", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/accounts?sort=bogus"),
      accountsListEnv([]) as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "sort");
  });

  test("rejects a ?limit above the max with 400", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/accounts?limit=1000"),
      accountsListEnv([]) as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("rejects an unrecognized query param with 400", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/accounts?bogus=1"),
      accountsListEnv([]) as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });

  test("?format=csv exports the leaderboard rows via the Postgres tier", async () => {
    const env = {
      ...createLocalArtifactEnv(),
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () =>
          Response.json({
            schema_version: 1,
            sort: "total_stake",
            limit: 20,
            account_count: 1,
            captured_at: new Date(1750000000000).toISOString(),
            block_number: 8454388,
            accounts: [
              {
                hotkey: "hk-a",
                coldkey: "ck-a",
                coldkey_count: 1,
                subnet_count: 1,
                uid_count: 1,
                validator_count: 1,
                miner_count: 0,
                total_stake_tao: null,
                total_emission_tao: 22.1,
                stake_dominance: null,
                latest_captured_at: new Date(1750000000000).toISOString(),
                latest_block_number: 8454388,
                subnets: [
                  {
                    netuid: 1,
                    uid: 0,
                    stake_alpha: null,
                    emission_alpha: 22.1,
                  },
                ],
              },
            ],
          }),
      },
    };
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/accounts?format=csv"),
      env as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType);
    assert.match(contentType, /text\/csv/);
    const lines = (await res.text()).trim().split("\r\n");
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^hk-a,ck-a,/);
    assert.equal(lines[1].split(",")[7], "");
    assert.equal(lines[1].split(",")[8], "22.1");
    assert.equal(lines[1].split(",")[9], "");
  });

  test("testnet has no variant (mainnet-only neurons-derived leaderboard)", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/testnet/accounts"),
      accountsListEnv([]) as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });
});

describe("accounts emission pricing and unavailable capital", () => {
  test("keeps root and per-subnet emission pricing without treating any weight as principal", () => {
    const data = buildAccountsListRaw(
      [
        { ...ROW, netuid: 0, hotkey: "hk", stake_tao: 10, emission_tao: 1 },
        { ...ROW, netuid: 1, hotkey: "hk", stake_tao: 400, emission_tao: 20 },
        { ...ROW, netuid: 5, hotkey: "hk", stake_tao: 60, emission_tao: 6 },
      ],
      {
        priceByNetuid: new Map<number, number | null>([
          [1, 0.25],
          [5, null],
        ]),
      },
    );
    const acct = data.accounts[0];
    assert.equal(acct.total_stake_tao, null);
    assert.equal(acct.stake_dominance, null);
    assert.ok(acct.subnets.every((subnet) => subnet.stake_alpha === null));
    assert.equal(acct.total_emission_tao, 6); // 1 + 20*0.25
    assert.equal(acct.subnet_count, 3); // membership footprint is unaffected
  });

  test("zero, missing, invalid, and unknown prices do not recover capital", () => {
    for (const price of [0, null, undefined, -1, Number.NaN]) {
      const data = buildAccountsListRaw(
        [{ ...ROW, stake_tao: 400, emission_tao: 2 }],
        {
          priceByNetuid: new Map<number, number | null>(
            price === undefined ? [] : [[1, price]],
          ),
        },
      );
      assert.equal(data.accounts[0].total_stake_tao, null);
      assert.equal(data.accounts[0].subnets[0].stake_alpha, null);
      assert.equal(data.accounts[0].total_emission_tao, 0);
      assert.equal(data.accounts[0].uid_count, 1);
      assert.equal(data.captured_at, new Date(ROW.captured_at).toISOString());
      assert.equal(data.block_number, ROW.block_number);
    }
  });
});

describe("a stake sort whose stake could not be read", () => {
  const unread = [
    { ...ROW, hotkey: "hk-a", emission_tao: 1 },
    { ...ROW, hotkey: "hk-b", netuid: 2, emission_tao: 9 },
  ];

  test("ranks by total_emission and says so, rather than tying every account", () => {
    for (const sort of ["total_stake", "stake_dominance"]) {
      const data = buildAccountsList(unread, {
        sort,
        priceByNetuid: ACCUMULATION_PRICES,
        capital: null,
      });
      assert.equal(data.sort, "total_emission");
      assert.match(
        data.sort_unavailable_reason ?? "",
        new RegExp(`^${sort} needs each account's stake`),
      );
      assert.deepEqual(
        data.accounts.map((a) => a.hotkey),
        ["hk-b", "hk-a"],
      );
      assert.ok(data.accounts.every((a) => a.total_stake_tao === null));
    }
  });

  test("a sort it honours, a stake read, or an empty page carries no reason", () => {
    const honoured = buildAccountsList(unread, {
      sort: "uid_count",
      priceByNetuid: ACCUMULATION_PRICES,
      capital: null,
    });
    assert.equal(honoured.sort, "uid_count");
    assert.equal("sort_unavailable_reason" in honoured, false);
    const read = buildAccountsList(unread, {
      sort: "total_stake",
      priceByNetuid: ACCUMULATION_PRICES,
      capital: {
        byColdkey: new Map(),
        networkTao: 10,
        capturedAt: 0,
        totals: new Map([["hk-a", 5]]),
      },
    });
    assert.equal(read.sort, "total_stake");
    assert.equal("sort_unavailable_reason" in read, false);
    assert.deepEqual(
      read.accounts.map((a) => a.hotkey),
      ["hk-a", "hk-b"],
    );
    const empty = buildAccountsList([], {
      sort: "total_stake",
      priceByNetuid: ACCUMULATION_PRICES,
    });
    assert.equal(empty.sort, "total_stake");
    assert.equal("sort_unavailable_reason" in empty, false);
  });
});

describe("hasLegacyAccountsListCapital", () => {
  const account = {
    total_stake_tao: null,
    stake_dominance: null,
    subnets: [{ stake_alpha: null }],
  };

  test("accepts fresh unavailable capital and schema-stable empty pages", () => {
    assert.equal(hasLegacyAccountsListCapital(buildAccountsList([ROW])), false);
    assert.equal(hasLegacyAccountsListCapital(buildAccountsList(null)), false);
    assert.equal(hasLegacyAccountsListCapital({ accounts: [account] }), false);
  });

  test("rejects positive, zero, and missing capital even on a capped page", () => {
    for (const value of [10, 0, undefined]) {
      for (const field of ["total_stake_tao", "stake_dominance"]) {
        assert.equal(
          hasLegacyAccountsListCapital({
            limit: 1,
            accounts: [{ ...account, [field]: value }],
          }),
          true,
        );
      }
      assert.equal(
        hasLegacyAccountsListCapital({
          accounts: [{ ...account, subnets: [{ stake_alpha: value }] }],
        }),
        true,
      );
    }
  });

  test("fails closed for malformed page, account, or membership shapes", () => {
    for (const value of [
      null,
      [],
      {},
      { accounts: null },
      { accounts: [null] },
      { accounts: [{ ...account, subnets: null }] },
      { accounts: [{ ...account, subnets: [null] }] },
    ]) {
      assert.equal(hasLegacyAccountsListCapital(value), true);
    }
  });
});

// MET-7467: capital is each listed address's own stake as a coldkey.
describe("buildAccountsList with the stake capital read", () => {
  const position = (
    hotkey: string,
    netuid: number,
    alpha: number,
    tao: number | null,
    priced_at: number | null = 1_750_000_000_000,
  ) => ({ hotkey, netuid, alpha, tao, priced_at, growth: null, yield: null });
  const capital = {
    byColdkey: new Map([
      // hk-a holds 100 alpha on its own netuid-1 pool (50 TAO), 30 alpha in
      // another hotkey's netuid-2 pool (15 TAO) and 10 TAO on root.
      [
        "hk-a",
        [
          position("hk-a", 1, 100, 50),
          position("hk-other", 2, 30, 15, 1_749_000_000_000),
          position("hk-a", 0, 10, 10, null),
        ],
      ],
      ["hk-c", [position("hk-c", 3, 5, null)]],
    ]),
    networkTao: 1000,
    capturedAt: 1_750_000_100_000,
  };
  const rows = [
    { ...ROW, hotkey: "hk-a", netuid: 1, uid: 0 },
    { ...ROW, hotkey: "hk-a", netuid: 2, uid: 4 },
    { ...ROW, hotkey: "hk-b", netuid: 1, uid: 1 },
    { ...ROW, hotkey: "hk-c", netuid: 3, uid: 2 },
  ];

  test("sums the address's own holdings, prices dominance, and ranks by them", () => {
    const data = buildAccountsList(rows, { capital });
    assert.equal(data.capital_source, "stake_pools");
    assert.equal(
      data.stake_captured_at,
      new Date(1_750_000_100_000).toISOString(),
    );
    assert.equal(
      data.stake_priced_at,
      new Date(1_749_000_000_000).toISOString(),
    );
    assert.deepEqual(
      data.accounts.map((a) => [
        a.hotkey,
        a.total_stake_tao,
        a.stake_dominance,
      ]),
      [
        ["hk-a", 75, 0.075],
        ["hk-b", 0, 0],
        // An unpriced holding leaves the total unknown, never a partial sum.
        ["hk-c", null, null],
      ],
    );
    const a = data.accounts[0]!;
    // Own alpha on the membership's own pool; the other hotkey's pool is not
    // this membership's.
    assert.deepEqual(
      a.subnets.map((s) => [s.netuid, s.stake_alpha]),
      [
        [1, 100],
        [2, 0],
      ],
    );
    assert.equal(hasLegacyAccountsListCapital(data), false);
    AccountsListArtifactSchema.parse(data);
  });

  /** A seam that records what each read names, answering from `capital`. */
  const recordingStore = () => {
    const asked = {
      holdings: [] as string[][],
      includeYield: [] as boolean[],
      totals: [] as string[][],
    };
    return {
      asked,
      store: {
        async accountsHoldings(
          coldkeys: readonly string[],
          { includeYield = true } = {},
        ) {
          asked.holdings.push([...coldkeys]);
          asked.includeYield.push(includeYield);
          return {
            byColdkey: new Map(
              coldkeys
                .filter((key) => capital.byColdkey.has(key))
                .map((key) => [key, capital.byColdkey.get(key)!]),
            ),
            networkTao: capital.networkTao,
            capturedAt: capital.capturedAt,
          };
        },
        async accountsTotals(coldkeys: readonly string[]) {
          asked.totals.push([...coldkeys]);
          const totals = new Map<string, number | null>([
            ["hk-a", 75],
            ["hk-c", null],
          ]);
          return { totals, networkTao: capital.networkTao };
        },
      },
    };
  };
  const page = async (sort: string, limit: number) => {
    const { asked, store } = recordingStore();
    const data = await readAccountsListPage(store, rows, {
      sort,
      limit,
      priceByNetuid: ACCUMULATION_PRICES,
    });
    assert.ok(data);
    return { asked, data };
  };

  test("reads positions for the limited page's accounts alone", async () => {
    // Stake sorts rank every account on its total, then read the page's.
    for (const sort of ["total_stake", "stake_dominance", "not-a-sort"]) {
      const { asked, data } = await page(sort, 1);
      assert.deepEqual(asked.totals, [["hk-a", "hk-b", "hk-c"]], sort);
      assert.deepEqual(asked.holdings, [["hk-a"]], sort);
      assert.deepEqual(asked.includeYield, [false], sort);
      assert.equal(data.account_count, 3);
      assert.equal(data.captured_at, buildAccountsList(rows).captured_at);
      assert.equal(data.block_number, buildAccountsList(rows).block_number);
      assert.deepEqual(
        data.accounts.map((a) => [a.hotkey, a.total_stake_tao]),
        [["hk-a", 75]],
      );
    }
    // The page past the held accounts: nothing ranks above holding nothing
    // except a holding, and an unknown total ranks last.
    const { asked, data } = await page("total_stake", 3);
    assert.deepEqual(asked.holdings, [["hk-a", "hk-b", "hk-c"]]);
    assert.deepEqual(
      data.accounts.map((a) => [a.hotkey, a.total_stake_tao]),
      [
        ["hk-a", 75],
        ["hk-b", 0],
        ["hk-c", null],
      ],
    );
    // The same page a read of every position gives.
    assert.deepEqual(
      data,
      buildAccountsList(rows, {
        capital,
        limit: 3,
        priceByNetuid: ACCUMULATION_PRICES,
      }),
    );
    // Any other sort ranks without capital and reads no totals.
    const emission = await page("uid_count", 1);
    assert.deepEqual(emission.asked.totals, []);
    assert.deepEqual(emission.asked.holdings, [["hk-a"]]);
    // A limit of 0 reads no position at all.
    assert.deepEqual((await page("total_stake", 0)).asked.holdings, [[]]);
  });

  test("an unavailable read leaves the page's capital null", async () => {
    const { store } = recordingStore();
    const options = { priceByNetuid: ACCUMULATION_PRICES, limit: 1 };
    assert.equal(
      await readAccountsListPage(
        { ...store, accountsTotals: async () => null },
        rows,
        options,
      ),
      null,
    );
    assert.equal(
      await readAccountsListPage(
        { ...store, accountsHoldings: async () => null },
        rows,
        { ...options, sort: "uid_count" },
      ),
      null,
    );
    // No ranking and a zero network total: dominance ranks nobody first.
    const read = await readAccountsListPage(
      {
        accountsHoldings: async () => ({
          byColdkey: new Map(),
          networkTao: 0,
          capturedAt: 0,
        }),
        accountsTotals: async () => ({ totals: new Map(), networkTao: 0 }),
      },
      rows,
      { ...options, sort: "stake_dominance" },
    );
    assert.ok(read);
    assert.equal(read.sort, "stake_dominance");
    assert.deepEqual(
      read.accounts.map((a) => [a.hotkey, a.stake_dominance]),
      [["hk-a", null]],
    );
    // No rows: nothing to rank, and no position read names anyone.
    const empty = recordingStore();
    await readAccountsListPage(empty.store, null, options);
    assert.deepEqual(empty.asked, {
      holdings: [[]],
      includeYield: [false],
      totals: [[]],
    });
  });

  test("without the read every capital key stays null and unsourced", () => {
    const data = buildAccountsList(rows);
    assert.equal(data.capital_source, null);
    for (const account of data.accounts) {
      assert.equal(account.total_stake_tao, null);
      assert.equal(account.stake_dominance, null);
      for (const subnet of account.subnets)
        assert.equal(subnet.stake_alpha, null);
    }
    AccountsListArtifactSchema.parse(data);
  });
});
