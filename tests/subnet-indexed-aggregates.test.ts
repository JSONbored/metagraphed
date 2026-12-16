import { loadValidatorNominatorsColdTier as oracleNominators } from "./helpers/validator-nominators-query-oracle.ts";
import { loadSubnetOhlcColdTier as oracleOhlc } from "./helpers/subnet-ohlc-query-oracle.ts";
import { loadSubnetEventSummaryColdTier as oracleSummary } from "./helpers/subnet-event-summary-query-oracle.ts";
import { loadAccountHistoryColdTier as oracleHistory } from "./helpers/account-history-query-oracle.ts";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  ACCOUNT_EVENTS_COLUMNS,
  type AccountEventsRow,
} from "../generated/lakehouse/types.ts";
import { loadSubnetOhlcColdTier } from "../src/subnet-ohlc-cold-tier.ts";
import { loadSubnetEventSummaryColdTier } from "../src/subnet-event-summary-cold-tier.ts";
import {
  foldSubnetEventSummaryRows,
  loadIndexedSubnetEventSummaryRows,
} from "../src/subnet-indexed-aggregates.ts";
import { loadAccountHistoryColdTier } from "../src/account-history-cold-tier.ts";
import {
  foldAccountHistoryRows,
  loadIndexedAccountHistoryRows,
} from "../src/account-history-indexed.ts";
import { encodeCursor } from "../src/cursor.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import { coreAccountFeed } from "./helpers/core-account-feed.ts";
import {
  loadAccountSummaryColdTier,
  foldSummaryGroups,
  loadValidatorNominatorsColdTier,
} from "../src/account-feeds-cold-tier.ts";
const fixture = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL("./fixtures/account-feeds/subnet-tree.json.gz", import.meta.url),
    ),
  ).toString(),
) as { rows: AccountEventsRow[] };
const NOW = 1790186400000;
const ACCOUNT = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
/** The chain core holding the fixture's rows (testnet's holds none), behind
 * a configured history owner. `corrupt()` fails its reads. */
function holding(network: "mainnet" | "testnet" = "mainnet") {
  const feed = coreAccountFeed(network === "mainnet" ? fixture.rows : []);
  return {
    env: {
      NATIVE_PROJECTIONS: "enabled",
      [NATIVE_FIXTURE_ENV]: "cfut_native_fixture",
    },
    corrupt: feed.fail,
  };
}

const db = new DatabaseSync(":memory:");
beforeAll(() => {
  db.exec(
    `CREATE TABLE events(${ACCOUNT_EVENTS_COLUMNS.map((name) => `${name} ${["event_kind", "hotkey", "coldkey"].includes(name) ? "TEXT" : ["amount_tao", "alpha_amount"].includes(name) ? "REAL" : "INTEGER"}`).join(",")})`,
  );
  const insert = db.prepare(
    `INSERT INTO events VALUES(${ACCOUNT_EVENTS_COLUMNS.map(() => "?").join(",")})`,
  );
  db.exec("BEGIN");
  for (const row of fixture.rows)
    insert.run(...ACCOUNT_EVENTS_COLUMNS.map((name) => row[name]));
  db.exec("COMMIT");
});
afterAll(() => db.close());
beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const sql = async (_env: unknown, text: string) =>
  db
    .prepare(
      text
        .replaceAll("chain.account_events", "events")
        .replaceAll(
          "date_trunc('day', to_timestamp(observed_at / 1000))",
          "strftime('%Y-%m-%d',observed_at/1000,'unixepoch')",
        ),
    )
    .all();

it("validator nominators preserve every window, ordering, page and total without SQL", async () => {
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const text = JSON.parse(String(init?.body)).query.replace(
      /ORDER BY ([a-z_]+) DESC, coldkey ASC/,
      "ORDER BY $1 DESC NULLS FIRST, coldkey ASC NULLS LAST",
    );
    return new Response(
      JSON.stringify({
        success: true,
        result: { rows: await sql(undefined, text) },
      }),
    );
  });
  vi.stubGlobal("fetch", fetch);
  for (const window of ["7d", "30d", "90d"]) {
    for (const sort of ["net_staked", "gross_staked", "last_activity"]) {
      for (const offset of [0, 1, 10]) {
        const query = { window, sort, limit: 2, offset };
        const expected = await oracleNominators(
          {
            NATIVE_PROJECTIONS: "enabled",
          },
          ACCOUNT,
          query,
          (env, text) =>
            sql(
              env,
              text.replace(
                /ORDER BY ([a-z_]+) DESC, coldkey ASC/,
                "ORDER BY $1 DESC NULLS FIRST, coldkey ASC NULLS LAST",
              ),
            ),
        );
        fetch.mockClear();
        expect(
          await loadValidatorNominatorsColdTier(holding().env, ACCOUNT, query),
        ).toEqual(expected);
        expect(fetch).not.toHaveBeenCalled();
      }
    }
  }
  expect(
    (await loadValidatorNominatorsColdTier(holding().env, ACCOUNT, {
      limit: 5,
      coldkey: ACCOUNT,
    }))!.data.nominator_count,
  ).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

it("a corrupt selected nominator feed declines without a paid fallback", async () => {
  const a = holding();
  a.corrupt();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(
    loadValidatorNominatorsColdTier(a.env, ACCOUNT, { limit: 20 }),
  ).rejects.toThrow("historical data is unavailable");
  expect(fetch).not.toHaveBeenCalled();
});

it("native OHLC candles match SQLite at every supported window boundary", async () => {
  const fetch = vi.fn(
    async (_url: unknown, init?: RequestInit) =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            rows: await sql(undefined, JSON.parse(String(init?.body)).query),
          },
        }),
      ),
  );
  vi.stubGlobal("fetch", fetch);
  for (const netuid of [1, 2, 3])
    for (const interval of ["1h", "1d"])
      for (const days of [1, 7, 90, 365]) {
        const query = { interval, days, limit: netuid === 1 ? 2 : 2000 };
        // Keep the frozen SQL aggregation intact. Feed it the complete
        // first and last buckets selected by the paginated contract.
        const width = interval === "1h" ? 3_600_000 : 86_400_000;
        const since = NOW - days * 86_400_000;
        const start = Math.floor(since / width) * width;
        const until = Math.ceil(NOW / width) * width;
        const expected = await oracleOhlc(
          {
            NATIVE_PROJECTIONS: "enabled",
          },
          netuid,
          query,
          (env, text) =>
            sql(
              env,
              text.replace(
                `observed_at >= ${since}`,
                `observed_at >= ${start} AND observed_at < ${until}`,
              ),
            ),
        );
        if (expected.kind !== "answer") throw new Error("Missing SQL oracle");
        const { candles, candle_count, window_truncated } = expected.data;
        const cut = window_truncated || Number(candle_count) > query.limit;
        const oldest = (candles as { bucket_start: number }[])[0];
        const edge = cut ? oldest.bucket_start : start;
        expected.data.next_before = new Date(edge).toISOString();
        expected.data.coverage_from = null;
        expected.data.coverage_until = null;
        const count = fetch.mock.calls.length;
        const native = await loadSubnetOhlcColdTier(
          holding().env,
          netuid,
          query,
        );
        expect(native).toEqual(expected);
        expect(native.kind).toBe("answer");
        expect(fetch).toHaveBeenCalledTimes(count);
      }
}, 60_000);

it("native subnet summaries match SQLite nullable aggregates and participants", async () => {
  for (const netuid of [1, 2, 3])
    for (const window of ["1d", "7d", "30d", "90d"]) {
      const expected = await oracleSummary(undefined, netuid, {
        window,
        limit: 4,
        query: sql,
      });
      expect(
        await loadSubnetEventSummaryColdTier(holding().env, netuid, {
          window,
          limit: 4,
        }),
      ).toEqual(expected);
    }
}, 60_000);

it("native account histories match SQLite filters and cursor boundaries", async () => {
  for (const account of [ACCOUNT, "5" + "a".repeat(47)])
    for (const query of [
      { limit: 2 },
      { limit: 3, offset: 2 },
      { limit: 500, netuid: 1 },
      { limit: 2, from: "2026-09-01", to: "2026-09-20" },
      { limit: 2, cursor: encodeCursor([20260923, 2]) },
      { limit: 3, cursor: encodeCursor([20260920, 2]), offset: 5 },
      { limit: 1, to: "2026-09-21", cursor: encodeCursor([20260920, 2]) },
      { limit: 1, cursor: "bad" },
    ]) {
      const expected = await oracleHistory(undefined, account, query, {
        queryFn: sql,
      });
      const native = await loadAccountHistoryColdTier(
        holding().env,
        account,
        query,
      );
      expect(native).toEqual(expected);
      expect(native).not.toBeNull();
    }
}, 60_000);

it("declines selected corrupt indexes and numeric overflow without querying SQL", async () => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const fetch = vi.fn(async () => {
    throw new Error("selected native index must not query SQL");
  });
  vi.stubGlobal("fetch", fetch);
  try {
    for (const mode of ["corrupt", "overflow"]) {
      const a = holding();
      if (mode === "corrupt") {
        a.corrupt();
      }
      const netuid = mode === "overflow" ? 99 : 1;
      expect(
        await loadSubnetOhlcColdTier(a.env, netuid, {
          interval: "1h",
          days: 365,
        }),
      ).toEqual({ kind: "gap" });
      await expect(
        loadSubnetEventSummaryColdTier(a.env, netuid, {
          window: "90d",
          limit: 2,
        }),
      ).rejects.toThrow("historical data is unavailable");
    }
    for (const limit of [0, 1.5, 5001])
      await expect(
        loadIndexedSubnetEventSummaryRows(holding().env, 1, 0, limit),
      ).rejects.toThrow("historical data is unavailable");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("bounds participant and kind memory without publishing partial totals", async () => {
  async function* events(count: number, mode: "kind" | "identity") {
    for (let i = 0; i < count; i++)
      yield {
        ...fixture.rows[0],
        event_kind: mode === "kind" ? `kind-${i}` : "StakeAdded",
        hotkey: mode === "identity" ? `key-${i}` : null,
        coldkey: null,
        uid: null,
      };
  }
  await expect(
    foldSubnetEventSummaryRows(events(4097, "kind"), 1),
  ).rejects.toThrow("kind budget");
  await expect(
    foldSubnetEventSummaryRows(events(131073, "identity"), 1),
  ).rejects.toThrow("participant budget");
});

it("bounds account day aggregation and skips null subnet and event-kind cells", async () => {
  async function* many(count: number) {
    for (let i = 0; i < count; i++)
      yield {
        ...fixture.rows[0],
        netuid: i,
        event_kind: null,
        observed_at: NOW,
      };
  }
  await expect(foldAccountHistoryRows(many(20001), 1)).rejects.toThrow(
    "group budget",
  );
  for (const need of [0, 1.5, 10001])
    await expect(
      loadIndexedAccountHistoryRows(holding().env, ACCOUNT, {}, need),
    ).rejects.toThrow("historical data is unavailable");
  async function* nullable() {
    yield { ...fixture.rows[0], netuid: null };
    yield { ...fixture.rows[0], netuid: 1, event_kind: null };
  }
  expect(await foldAccountHistoryRows(nullable(), 1)).toMatchObject([
    { netuid: 1, event_kinds: "", event_count: 1 },
  ]);
  const a = holding();
  a.corrupt();
  await expect(
    loadAccountHistoryColdTier(a.env, ACCOUNT, { limit: 1 }),
  ).rejects.toThrow("historical data is unavailable");
});

it("account summaries preserve complete physical history and recent ordering through the real indexed reader", async () => {
  const fetch = vi.fn(() => {
    throw new Error("SQL must not run");
  });
  vi.stubGlobal("fetch", fetch);
  for (const address of [
    ACCOUNT,
    "5Fv5t8frGG3MKtahp4WafKPmT5xZDbqWf8aFZpXyvjHTgzzx",
  ]) {
    const groups = db
      .prepare(
        "SELECT event_kind AS kind,netuid,COUNT(*) AS count,MIN(block_number) AS fb,MAX(block_number) AS lb,MIN(observed_at) AS fo,MAX(observed_at) AS lo FROM events WHERE hotkey=? OR coldkey=? GROUP BY event_kind,netuid",
      )
      .all(address, address);
    const recent = db
      .prepare(
        "SELECT * FROM events WHERE hotkey=? OR coldkey=? ORDER BY observed_at DESC,block_number DESC,event_index DESC LIMIT 20",
      )
      .all(address, address);
    const expected = foldSummaryGroups(groups);
    const actual = await loadAccountSummaryColdTier(holding().env, address, {
      recentLimit: 20,
    });
    expect(actual.declined).toBeUndefined();
    if (actual.declined) throw new Error("Qualified account summary declined");
    expect(actual.agg).toEqual(expected.agg);
    expect(actual.scanned).toBe(expected.agg.c);
    expect(actual.complete).toBe(true);
    const ordered = (rows: Record<string, unknown>[]) =>
      rows.toSorted((a, b) => String(a.kind).localeCompare(String(b.kind)));
    expect(ordered(actual.kinds)).toEqual(ordered(expected.kinds));
    expect(actual.recent).toEqual(recent);
  }
  expect(fetch).not.toHaveBeenCalled();
});

import {
  loadChainEventIdentityRollup,
  CHAIN_WEIGHTS_ROLLUP,
  CHAIN_SERVING_ROLLUP,
} from "../src/chain-event-rollup-cold-tier.ts";
import {
  foldSubnetIdentities,
  loadIndexedSubnetIdentities,
} from "../src/indexed-subnet-identities.ts";
import { nativeAccountRow } from "./helpers/native-account-row.ts";

it("native subnet participant rows and complete totals match independent SQLite", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("SQL forbidden");
    }),
  );
  const normalize = (
    value: Awaited<ReturnType<typeof loadChainEventIdentityRollup>>,
  ) =>
    value.kind === "answer"
      ? {
          ...value,
          rollup: {
            ...value.rollup,
            rows: value.rollup.rows.toSorted((a, b) =>
              JSON.stringify(a).localeCompare(JSON.stringify(b)),
            ),
          },
        }
      : value;
  for (const spec of [
    CHAIN_WEIGHTS_ROLLUP,
    CHAIN_SERVING_ROLLUP,
    { ...CHAIN_WEIGHTS_ROLLUP, eventKind: "StakeAdded" },
  ])
    for (const netuid of [1, 7, 65535])
      for (const windowDays of [7, 30]) {
        const options = { windowDays, netuid, limit: 1000, now: NOW };
        const expected = await loadChainEventIdentityRollup({}, spec, {
          ...options,
          query: sql,
        });
        const actual = await loadChainEventIdentityRollup(
          holding().env,
          spec,
          options,
        );
        expect(normalize(actual)).toEqual(normalize(expected));
      }
  expect(
    (
      await loadIndexedSubnetIdentities(
        holding("testnet").env,
        CHAIN_WEIGHTS_ROLLUP,
        1,
        0,
        5,
        "testnet",
      )
    )?.rows,
  ).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
it("subnet participant totals include null identities and survive pagination, with bounded memory", async () => {
  const input = [
    nativeAccountRow({ uid: 4, netuid: 1, observed_at: 200 }),
    nativeAccountRow({ uid: 4, netuid: 1, observed_at: 100 }),
    nativeAccountRow({ uid: null, netuid: 1, observed_at: null }),
    nativeAccountRow({ uid: 5, netuid: 1, observed_at: 300 }),
  ];
  async function* rows() {
    yield* input;
  }
  expect(await foldSubnetIdentities(rows(), CHAIN_WEIGHTS_ROLLUP, 1)).toEqual({
    rows: [
      { netuid: 1, uid: 4, weight_sets: 2, first_set: 100, last_set: 200 },
    ],
    totals: { weight_sets: 4, distinct_setters: 3, newest_observed: 300 },
  });
  async function* many() {
    for (let i = 0; i <= 100000; i++)
      yield { ...fixture.rows[0], hotkey: `key${i}` };
  }
  await expect(
    foldSubnetIdentities(many(), CHAIN_SERVING_ROLLUP, 1),
  ).rejects.toThrow("participant budget");
});

it("native subnet participant misses and coverage failures stay distinct", async () => {
  const options = { netuid: 1, windowDays: 7, now: NOW };
  expect(
    await loadChainEventIdentityRollup({}, CHAIN_WEIGHTS_ROLLUP, options),
  ).toEqual({ kind: "miss" });
  expect(
    await loadChainEventIdentityRollup(
      { NATIVE_PROJECTIONS: "enabled" },
      CHAIN_WEIGHTS_ROLLUP,
      options,
    ),
  ).toEqual({ kind: "gap" });
});
