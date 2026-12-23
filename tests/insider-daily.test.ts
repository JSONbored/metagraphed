// The insider daily lane and the two reads over it: migration 0121's table
// and its upsert guard executed on PGlite, the lane's coverage floor and
// verdicts, the score replayed from stored signal values, and the REST
// routes and MCP tools over a bound read store.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, test } from "vitest";
import {
  buildChainInsiderScores,
  buildInsiderScoreHistory,
  declineInsiderScoreHistory,
  INSIDER_DAILY_COVERAGE_FLOOR,
  INSIDER_DAILY_READ_CONCURRENCY,
  INSIDER_DAILY_RETRY_WAITS_MS,
  insiderDailyBinds,
  insiderDailyRow,
  insiderDailyUpsertSql,
  loadInsiderScoreHistory,
  loadInsiderScoresLatest,
  runSubnetInsiderDailyLane,
  SUBNET_INSIDER_DAILY_LANE,
  SUBNET_INSIDER_DAILY_TABLE,
} from "../src/insider-daily.ts";
import { scoreInsiderSignals } from "../src/insider-score.ts";
import { NATIVE_PRODUCER_LANES } from "../src/pg-producer-store.ts";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import { SUBNET_INSIDER_DAILY_TABLES } from "../src/read-store-tables.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import type {
  InsiderLeversRead,
  InsiderSignalsRead,
} from "../src/insider-signals-store.ts";
import type { OwnerLinksRead } from "../src/owner-links-store.ts";
import { SubnetInsiderScoreHistoryArtifactSchema } from "../schemas-src/routes/subnet-insider-score-history.ts";
import { ChainInsiderScoresArtifactSchema } from "../schemas-src/routes/chain-insider-scores.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const MIGRATION = readFileSync(
  new URL(
    "../migrations/postgres/0121_subnet_insider_daily.sql",
    import.meta.url,
  ),
  "utf8",
);

const T = 1_764_633_600_000; // 2025-12-02T00:00:00Z
const DAY = "2025-12-02";

const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;
const OWNER = ss58(hex("0a"));
const OWNER_HOTKEY = ss58(hex("0b"));
const MINER = ss58(hex("3a"));
const MINER_HOTKEY = ss58(hex("3b"));

const LINKS: OwnerLinksRead = {
  block_number: 9_000_000,
  captured_ms: T,
  owner_coldkey: OWNER,
  owner_hotkey: OWNER_HOTKEY,
  owner_hotkeys: [{ hotkey: OWNER_HOTKEY, uids: [0] }],
  accounts: [],
  child_keys: null,
  coverage: {
    relations_from: null,
    relations_through: null,
    relations_derived: false,
    stake_transfers_derived: false,
    transfers_from: null,
    transfers_through: null,
    transfers_folded: false,
  },
  transfers_capped: false,
  stake_transfers_capped: false,
};
const READ: InsiderSignalsRead = {
  block_number: 9_000_000,
  captured_ms: T,
  registered_at_block: 8_000_000,
  days: [
    {
      day: DAY,
      block_number: 9_000_000,
      neurons: [
        {
          uid: 0,
          hotkey: OWNER_HOTKEY,
          coldkey: OWNER,
          validator_permit: true,
          stake: 100,
          dividends: 100,
          incentive: 0,
        },
        {
          uid: 1,
          hotkey: MINER_HOTKEY,
          coldkey: MINER,
          validator_permit: false,
          stake: 0,
          dividends: 0,
          incentive: 100,
        },
      ],
    },
  ],
  weights: null,
  registrants: [],
  registrants_capped: false,
  funders: null,
  funders_from: null,
};
const LEVERS: InsiderLeversRead = {
  holdings_alpha: null,
  emission: [],
  stake_days: null,
  stake_days_from: null,
  locks: null,
  decaying: null,
  outflows: null,
  outflows_capped: false,
  actions: null,
  entry_changes: null,
  split: null,
  split_before: null,
  burned_fractions: [],
  owner_events: null,
};
const READS = { links: LINKS, inputs: READ, levers: LEVERS };

const GROUP: Record<string, string> = {
  C: "control",
  D: "self-dealing",
  E: "exit",
  G: "levers",
  O: "ownership",
};
// Every scored factor measured, summing to 50 of 100 (tests/insider-score.test.ts).
const MEASURED: Record<string, number> = {
  C1: 0.5,
  C2: 0.8,
  C3: 0.2,
  D1: 0.35,
  D2: 0.1,
  D3: 5,
  D4: 0.5,
  D6: 0.475,
  E1: 0.3,
  E2: 1,
  G2: 0.18,
  G3: 0.4,
  G4: 3,
  O1: 0,
};
const stored = (values: Record<string, number | null>) =>
  JSON.stringify(
    Object.entries(values).map(([id, value]) => ({
      id,
      group: GROUP[id[0]!],
      value,
    })),
  );
const dayRow = (
  netuid: number,
  day: string,
  block: number,
  values: Record<string, number | null> = MEASURED,
  age: number | null = 400,
) => ({
  netuid,
  snapshot_date: day,
  observed_block: block,
  subnet_age_days: age,
  signals: stored(values),
  captured_at: Date.parse(`${day}T05:17:00Z`),
});

let db: PGlite;

async function insert(rows: ReturnType<typeof dayRow>[]) {
  await db.query(insiderDailyUpsertSql(rows.length), insiderDailyBinds(rows));
}

/** The read store a native app binds: `?` placeholders over the app schema. */
const readStoreEnv = () => {
  const query = async <T>(text: string, values: unknown[] = []) =>
    (await db.query<T>(toPositionalPlaceholders(text), values)).rows;
  return {
    NATIVE_READ_STORE: {
      tables: [...SUBNET_INSIDER_DAILY_TABLES],
      store: {
        query,
        first: async <T>(text: string, values?: unknown[]) =>
          (await query<T>(text, values))[0] ?? null,
      },
    },
  };
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec("CREATE SCHEMA app;");
  await db.exec(MIGRATION);
  await db.exec("SET search_path TO app;");
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec("TRUNCATE subnet_insider_daily;");
});

describe("migration 0121 and the upsert", () => {
  test("a day's row is replaced only from a block at least as new", async () => {
    await insert([dayRow(7, DAY, 9_000_000, { C1: 0.5 })]);
    await insert([dayRow(7, DAY, 8_999_000, { C1: 0.9 })]);
    let [row] = (
      await db.query<Row>(
        "SELECT observed_block, signals FROM subnet_insider_daily",
      )
    ).rows;
    assert.equal(Number(row!.observed_block), 9_000_000);
    assert.equal((row!.signals as Row[])[0]!.value, 0.5);

    await insert([dayRow(7, DAY, 9_000_100, { C1: 0.2 })]);
    [row] = (
      await db.query<Row>(
        "SELECT observed_block, signals FROM subnet_insider_daily",
      )
    ).rows;
    assert.equal(Number(row!.observed_block), 9_000_100);
    assert.equal((row!.signals as Row[])[0]!.value, 0.2);
  });

  test("root, a non-array signals cell and a malformed day are refused", async () => {
    await assert.rejects(insert([dayRow(0, DAY, 1)]));
    await assert.rejects(
      db.query(
        "INSERT INTO subnet_insider_daily VALUES (7, $1, 1, NULL, '{}'::jsonb, $2)",
        [DAY, T],
      ),
    );
    await assert.rejects(insert([dayRow(7, "2025-12-2", 1)]));
  });

  test("the table is declared where the native app and its lane read it", () => {
    assert.equal(SUBNET_INSIDER_DAILY_TABLE, "subnet_insider_daily");
    assert.equal(SUBNET_INSIDER_DAILY_LANE, "subnet-insider-daily");
    assert.ok(NATIVE_SOURCE_RELATIONS.app.includes(SUBNET_INSIDER_DAILY_TABLE));
    assert.ok(NATIVE_PRODUCER_LANES.includes(SUBNET_INSIDER_DAILY_LANE));
    assert.deepEqual(
      [...SUBNET_INSIDER_DAILY_TABLES],
      [SUBNET_INSIDER_DAILY_TABLE],
    );
  });
});

describe("the lane", () => {
  const records: LaneHealthRecord[] = [];
  const laneHealthDb = {
    insert: async (record: LaneHealthRecord) => {
      records.push(record);
      return [];
    },
  } as never;
  const sql = {
    unsafe: async (text: string, values?: unknown[]) =>
      (await db.query(text, (values ?? []) as never[])).rows,
  };
  const count = async () =>
    Number(
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM subnet_insider_daily",
        )
      ).rows[0]!.n,
    );
  const netuids = (n: number) => async () =>
    Array.from({ length: n + 1 }, (_, i) => i);

  beforeEach(() => {
    records.length = 0;
  });

  test("writes every subnet's signals, never root, and reports ok", async () => {
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async () => READS,
        sql,
        laneHealthDb,
        now: () => T,
      },
    );
    assert.equal(out.ok, true);
    assert.equal(out.captured, INSIDER_DAILY_COVERAGE_FLOOR);
    assert.equal(out.snapshot_date, DAY);
    assert.equal(await count(), INSIDER_DAILY_COVERAGE_FLOOR);
    const zero = await db.query(
      "SELECT 1 FROM subnet_insider_daily WHERE netuid = 0",
    );
    assert.equal(zero.rows.length, 0);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.lane, SUBNET_INSIDER_DAILY_LANE);
    assert.equal(records[0]!.verdict, "ok");

    // The stored values replay to the live score.
    const [row] = (
      await db.query<Row>("SELECT * FROM subnet_insider_daily WHERE netuid = 1")
    ).rows;
    assert.equal(Number(row!.subnet_age_days), 138);
    const point = buildInsiderScoreHistory([row!], 1).points[0]!;
    assert.equal(point.coverage, 0.34);
    assert.equal(point.score, null);
    assert.equal(point.values.C1, 1);
  });

  test("a short pass writes nothing and says why", async () => {
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async (netuid) => (netuid === 1 ? null : READS),
        sql,
        laneHealthDb,
        now: () => T,
        sleep: async () => {},
      },
    );
    assert.equal(out.ok, false);
    assert.equal(out.reason, "partial_coverage");
    assert.equal(out.captured, INSIDER_DAILY_COVERAGE_FLOOR - 1);
    assert.equal(await count(), 0);
    assert.equal(records[0]!.verdict, "stale");
    assert.match(String(records[0]!.detail), /under the 100 floor/);
  });

  test("a subnet the pool refused is read again after a pause, and only those", async () => {
    // 2026-12-06 05:17Z: a full pool answered 132 of 134 reads with a
    // refusal, which the loader returns as null, and the day went unwritten.
    const reads = new Map<number, number>();
    const waits: number[] = [];
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async (netuid) => {
          const attempt = (reads.get(netuid) ?? 0) + 1;
          reads.set(netuid, attempt);
          // Every subnet past 2 is refused once; subnet 7 twice.
          if (netuid > 2 && attempt === 1) return null;
          if (netuid === 7 && attempt === 2) return null;
          return READS;
        },
        sql,
        laneHealthDb,
        now: () => T,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    assert.equal(out.ok, true);
    assert.equal(out.captured, INSIDER_DAILY_COVERAGE_FLOOR);
    assert.equal(await count(), INSIDER_DAILY_COVERAGE_FLOOR);
    assert.deepEqual(waits, INSIDER_DAILY_RETRY_WAITS_MS.slice(0, 2));
    assert.equal(reads.get(1), 1);
    assert.equal(reads.get(2), 1);
    assert.equal(reads.get(3), 2);
    assert.equal(reads.get(7), 3);
    assert.equal(records[0]!.verdict, "ok");
  });

  test("one subnet is read at a time, so the pass never holds the pool", async () => {
    // 2026-12-07 05:17Z: three subnets at once, each read several statements
    // wide, held all 16 of the pool's slots and refused 132 of 134 reads.
    let inFlight = 0;
    let most = 0;
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async () => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          return READS;
        },
        sql,
        laneHealthDb,
        now: () => T,
      },
    );
    assert.equal(out.ok, true);
    assert.equal(INSIDER_DAILY_READ_CONCURRENCY, 1);
    assert.equal(most, 1);
  });

  test("a subnet still unread after every pause leaves the pass short", async () => {
    const waits: number[] = [];
    let readsOfOne = 0;
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async (netuid) => {
          if (netuid !== 1) return READS;
          readsOfOne += 1;
          return null;
        },
        sql,
        laneHealthDb,
        now: () => T,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    assert.equal(out.reason, "partial_coverage");
    assert.deepEqual(waits, [...INSIDER_DAILY_RETRY_WAITS_MS]);
    assert.equal(readsOfOne, 1 + INSIDER_DAILY_RETRY_WAITS_MS.length);
    assert.equal(await count(), 0);
  });

  test("a failed read writes nothing, reports, and does not throw", async () => {
    const out = await runSubnetInsiderDailyLane(
      {},
      {
        netuids: netuids(INSIDER_DAILY_COVERAGE_FLOOR),
        read: async (netuid) => {
          if (netuid === 50) throw new Error("pool exhausted");
          return READS;
        },
        sql,
        laneHealthDb,
        now: () => T,
      },
    );
    assert.equal(out.ok, false);
    assert.equal(out.reason, "pass_failed");
    assert.equal(await count(), 0);
    assert.match(String(records[0]!.detail), /pool exhausted/);
  });

  test("no subnets read and no store bound each report stale", async () => {
    const unlisted = await runSubnetInsiderDailyLane(
      {},
      { netuids: async () => null, sql, laneHealthDb, now: () => T },
    );
    assert.equal(unlisted.reason, "subnets_unavailable");
    const unbound = await runSubnetInsiderDailyLane(
      {},
      { netuids: netuids(1), laneHealthDb, now: () => T },
    );
    assert.equal(unbound.reason, "no_store_bound");
    assert.deepEqual(
      records.map((record) => record.verdict),
      ["stale", "stale"],
    );
  });

  test("a row holds each signal's id, group and value, and nothing else", () => {
    const row = insiderDailyRow(7, READS, DAY, T);
    const signals = JSON.parse(row.signals) as Row[];
    assert.ok(signals.length >= 13);
    for (const signal of signals)
      assert.deepEqual(Object.keys(signal).sort(), ["group", "id", "value"]);
    assert.equal(row.observed_block, 9_000_000);
  });
});

describe("the score replayed from stored values", () => {
  test("a day scores as the method scores its values, and the values ride along", () => {
    const data = buildInsiderScoreHistory(
      [dayRow(7, "2025-12-01", 8_990_000), dayRow(7, DAY, 9_000_000)],
      7,
      { window: "30d" },
    );
    const expected = scoreInsiderSignals(
      Object.entries(MEASURED).map(([id, value]) => ({
        id,
        group: GROUP[id[0]!] as "control",
        value,
      })),
      400,
    );
    assert.equal(expected.score, 50);
    assert.equal(data.points[1]!.score, 50);
    assert.equal(data.points[1]!.band, "elevated");
    assert.equal(data.points[1]!.values.D3, 5);
    assert.equal(data.point_count, 2);
    assert.equal(data.distinct_observations, 2);
    assert.equal(data.oldest_day, "2025-12-01");
    assert.equal(data.captured_from, "2025-12-01");
    assert.equal(data.window_truncated, true);
    SubnetInsiderScoreHistoryArtifactSchema.parse(data);
  });

  test("a day carrying the previous block is flagged and not counted twice", () => {
    const data = buildInsiderScoreHistory(
      [dayRow(7, "2025-12-01", 9_000_000), dayRow(7, DAY, 9_000_000)],
      7,
    );
    assert.equal(data.points[1]!.repeats_previous_observation, true);
    assert.equal(data.distinct_observations, 1);
  });

  test("a young subnet's control weighs half on replay too", () => {
    const old = buildInsiderScoreHistory([dayRow(7, DAY, 1)], 7).points[0]!;
    const young = buildInsiderScoreHistory([dayRow(7, DAY, 1, MEASURED, 10)], 7)
      .points[0]!;
    assert.equal(old.young, false);
    assert.equal(young.young, true);
    assert.notEqual(young.score, old.score);
  });

  test("a malformed cell or signal is dropped, never scored", () => {
    const data = buildInsiderScoreHistory(
      [
        { ...dayRow(7, DAY, 1), signals: "not json" },
        {
          ...dayRow(7, "2025-12-03", 2),
          signals: [
            { id: "C1", group: "control", value: 0.5 },
            { id: "C2", group: "bogus", value: 1 },
          ],
        },
      ],
      7,
    );
    assert.deepEqual(data.points[0]!.values, {});
    assert.equal(data.points[0]!.score, null);
    assert.deepEqual(data.points[1]!.values, { C1: 0.5 });
  });

  test("the decline says the read was not made", () => {
    const data = declineInsiderScoreHistory(7, { window: "90d" });
    assert.deepEqual(data.degraded, { reason: "unavailable" });
    assert.equal(data.point_count, null);
    assert.equal(data.captured_from, null);
    assert.equal(data.window_truncated, null);
    SubnetInsiderScoreHistoryArtifactSchema.parse(data);
  });

  test("a day stored before v2 keeps its measured score and says how much was measured", () => {
    const earlier = Object.fromEntries(
      Object.entries(MEASURED).filter(([id]) => id !== "D6" && id !== "G4"),
    );
    const data = buildInsiderScoreHistory(
      [dayRow(114, DAY, 1, { ...earlier, G1: 0, D4: 1 })],
      114,
    );
    const [point] = data.points;
    assert.ok(Math.abs(point!.coverage - 0.86) < 1e-9);
    // Its concentration is stated on replay, and in the ranking.
    assert.deepEqual(point!.notices, [
      "One miner account, or accounts sharing one first funder, hold 100% of the miner incentive (D4).",
    ]);
    const ranked = buildChainInsiderScores([
      dayRow(114, DAY, 1, { ...earlier, D4: 1 }),
      dayRow(3, DAY, 1, { ...earlier, D4: 0.33 }),
    ]);
    assert.deepEqual(
      ranked.subnets.map((s) => [s.netuid, s.notices.length]),
      [
        [114, 1],
        [3, 0],
      ],
    );
    ChainInsiderScoresArtifactSchema.parse(ranked);
  });

  test("the chain ranking puts the highest first and the withheld last", () => {
    const data = buildChainInsiderScores([
      dayRow(3, DAY, 1, { C1: 0.5 }),
      dayRow(5, DAY, 1, { ...MEASURED, E1: 0.5, E2: 2 }),
      dayRow(9, DAY, 1),
    ]);
    assert.deepEqual(
      data.subnets.map((s) => [s.netuid, s.rank]),
      [
        [5, 1],
        [9, 2],
        [3, null],
      ],
    );
    assert.equal(data.subnet_count, 3);
    assert.equal(data.scored_count, 2);
    assert.equal(data.day, DAY);
    assert.equal(data.degraded, undefined);
    ChainInsiderScoresArtifactSchema.parse(data);
    const declined = buildChainInsiderScores(null);
    assert.deepEqual(declined.degraded, { reason: "unavailable" });
    assert.equal(declined.subnet_count, null);
    ChainInsiderScoresArtifactSchema.parse(declined);
  });
});

describe("the loaders over the table", () => {
  test("history reads one subnet's window, oldest first", async () => {
    await insert([
      dayRow(7, "2025-08-01", 1),
      dayRow(7, "2025-11-20", 2),
      dayRow(7, DAY, 3),
      dayRow(8, DAY, 3),
    ]);
    const { NATIVE_READ_STORE } = readStoreEnv();
    const rows = await loadInsiderScoreHistory(NATIVE_READ_STORE.store, 7, {
      window: "30d",
      nowMs: T,
    });
    assert.deepEqual(
      rows!.map((row) => row.snapshot_date),
      ["2025-11-20", DAY],
    );
    assert.equal(
      await loadInsiderScoreHistory(NATIVE_READ_STORE.store, 7, {
        window: "7d",
      }),
      null,
    );
    assert.equal(await loadInsiderScoreHistory(undefined, 7), null);
  });

  test("the latest read takes the newest day only", async () => {
    await insert([
      dayRow(7, "2025-12-01", 1),
      dayRow(7, DAY, 2),
      dayRow(8, DAY, 2),
    ]);
    const { NATIVE_READ_STORE } = readStoreEnv();
    const rows = await loadInsiderScoresLatest(NATIVE_READ_STORE.store);
    assert.deepEqual(
      rows!.map((row) => [Number(row.netuid), row.snapshot_date]),
      [
        [7, DAY],
        [8, DAY],
      ],
    );
  });
});

describe("the routes and MCP tools", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown = readStoreEnv()) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );

  test("the history route serves the stored days, scored", async () => {
    await insert([dayRow(7, new Date().toISOString().slice(0, 10), 5)]);
    const res = await get("/api/v1/subnets/7/insider-score/history");
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.window, "90d");
    assert.equal(data.point_count, 1);
    assert.equal(((data.points as Row[])[0] as Row).score, 50);
  });

  test("the history route declines without a store and refuses a bad window", async () => {
    const res = await get("/api/v1/subnets/7/insider-score/history", {});
    const data = ((await res.json()) as Row).data as Row;
    assert.deepEqual(data.degraded, { reason: "unavailable" });
    const bad = await get("/api/v1/subnets/7/insider-score/history?window=7d");
    assert.equal(bad.status, 400);
  });

  test("the chain route ranks the newest day", async () => {
    await insert([dayRow(7, DAY, 5), dayRow(8, DAY, 5, { C1: 0.1 })]);
    const res = await get("/api/v1/chain/insider-scores");
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.scored_count, 1);
    assert.equal(((data.subnets as Row[])[0] as Row).netuid, 7);
  });

  test("a spent data budget is a 429 before either route reads", async () => {
    let limited = 0;
    let reads = 0;
    const env = {
      NATIVE_READ_STORE: {
        tables: [...SUBNET_INSIDER_DAILY_TABLES],
        store: {
          query: async () => {
            reads += 1;
            return [];
          },
          first: async () => {
            reads += 1;
            return null;
          },
        },
      },
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    };
    for (const path of [
      "/api/v1/subnets/7/insider-score/history",
      "/api/v1/chain/insider-scores",
    ]) {
      const res = await get(path, env);
      assert.equal(res.status, 429, path);
    }
    assert.equal(limited, 2);
    assert.equal(reads, 0);
  });

  test("neither route has a testnet variant", async () => {
    for (const path of [
      "/api/v1/testnet/subnets/7/insider-score/history",
      "/api/v1/testnet/chain/insider-scores",
    ]) {
      const res = await get(path, {});
      assert.equal(res.status, 404, path);
    }
  });

  test("the MCP tools answer the same readings", async () => {
    await insert([dayRow(7, DAY, 5), dayRow(8, DAY, 5, { C1: 0.1 })]);
    const call = async (name: string, args: Row) => {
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
        { ...createLocalArtifactEnv(), ...readStoreEnv() } as never,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      return ((await res.json()) as Row).result as Row;
    };
    const scores = (await call("get_chain_insider_scores", {}))
      .structuredContent as Row;
    assert.equal(scores.scored_count, 1);
    const history = (
      await call("get_subnet_insider_score_history", {
        netuid: 7,
        window: "365d",
      })
    ).structuredContent as Row;
    assert.equal(history.window, "365d");
    assert.equal(history.method, "insider-v2");
  });
});
