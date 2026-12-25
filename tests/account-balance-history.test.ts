// One account's balance by UTC day: migration 0070's state.balance_days read
// on PGlite through the state store (src/db/state-balance-days.ts), the
// window and the carried-in row, the pure builder's TAO conversion, the
// decline when the store is unbound or failing, and the REST route and MCP
// tool over a bound store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  balanceHistoryWindow,
  buildAccountBalanceHistory,
  declineAccountBalanceHistory,
  loadAccountBalanceHistory,
  type AccountBalanceHistoryRead,
} from "../src/account-balance-history.ts";
import {
  selectedBalanceHistoryStore,
  type BalanceDayRow,
  type BalanceHistoryStore,
} from "../src/account-balance-history-store.ts";
import {
  BALANCE_HISTORY_ROW_CAP,
  CAPTURED_FROM_TTL_MS,
  createStateBalanceDaysStore,
  createStateBalancesStore,
} from "../src/db/state-balance-days.ts";
import { FINNEY_GENESIS_HASH } from "../src/health-probe-core.ts";
import { raoBigToTao } from "../src/lib/rao.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import { AccountBalanceHistoryArtifactSchema } from "../schemas-src/routes/account-balance-history.ts";
import { handleRequest } from "../workers/api.ts";
import { handleAccountBalanceHistory } from "../workers/request-handlers/entities.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const hex = (byte: string) => byte.repeat(32);
const ss58 = (key: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key, "hex"))) as string;
const ACCOUNT_HEX = hex("0a");
const OTHER_HEX = hex("0b");
const ACCOUNT = ss58(ACCOUNT_HEX);
const EMPTY = ss58(hex("0c"));
const BAD = `${ACCOUNT.slice(0, -1)}${ACCOUNT.endsWith("a") ? "b" : "a"}`;

const NOW = Date.UTC(2026, 11, 4, 15, 0, 0); // 2026-12-04T15:00:00Z
const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const daysAgo = (n: number, from = Date.now()) => dayOf(from - n * DAY_MS);

const RAO = 1_000_000_000n;

let db: PGlite;
const run =
  (runner: PGlite) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];

async function insert(
  account: string,
  day: string,
  free: bigint,
  { reserved = 0n, frozen = 0n, block = 1_000 } = {},
) {
  await db.query(
    "INSERT INTO balance_days (account, day, free, reserved, frozen, block_number) " +
      "VALUES (decode($1, 'hex'), $2::date, $3::bigint, $4::bigint, $5::bigint, $6)",
    [account, day, String(free), String(reserved), String(frozen), block],
  );
}

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0136_state_balance_close_parts.sql",
    "0137_state_balance_day_locks.sql",
    "0138_state_genesis_balances.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${name}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec("SET search_path TO state");
});

/** A read of fixed rows, for the builder. */
const read = (
  rows: BalanceDayRow[],
  {
    since = "2026-09-05",
    through = "2026-12-04",
    captured_from = "2026-08-01",
  }: Partial<AccountBalanceHistoryRead> = {},
): AccountBalanceHistoryRead => ({ rows, since, through, captured_from });

const row = (
  day: string,
  free: string,
  { carried = false, reserved = "0", frozen = "0", block = "100" } = {},
): BalanceDayRow => ({
  day,
  free,
  reserved,
  frozen,
  block_number: block,
  carried,
});

describe("the state store", () => {
  test("the table is a declared state relation", () => {
    assert.ok(NATIVE_SOURCE_RELATIONS.state.includes("balance_days"));
  });

  test("a historical page reads both lock layouts across the upgrade", async () => {
    await db.query(
      "INSERT INTO balance_days (account, day, free, reserved, frozen, " +
        "misc_frozen, fee_frozen, block_number) VALUES " +
        "(decode($1, 'hex'), '2024-05-21', 14, 3, NULL, 7, 9, 3008749)",
      [ACCOUNT_HEX],
    );
    await insert(ACCOUNT_HEX, "2024-05-22", 14n, {
      frozen: 9n,
      block: 3015236,
    });
    const store = createStateBalanceDaysStore({ query: run(db) });
    const since = "2024-05-21";
    const through = "2024-05-22";
    const data = buildAccountBalanceHistory(
      { ...(await store.read(ACCOUNT, since, through)), since, through },
      ACCOUNT,
    );
    AccountBalanceHistoryArtifactSchema.parse(data);
    const [old, modern] = data.points;
    assert.equal(old.frozen_rao, null);
    assert.equal(old.misc_frozen_rao, "7");
    assert.equal(old.fee_frozen_rao, "9");
    assert.equal(modern.frozen_rao, "9");
    assert.equal(modern.misc_frozen_rao, undefined);
  });

  test("the reads are keyed by the account and bounded", async () => {
    const asked: [string, unknown[]][] = [];
    const store = createStateBalanceDaysStore({
      query: async <T>(text: string, values: unknown[] = []) => {
        asked.push([text, values]);
        return run(db)<T>(text, values);
      },
    });
    await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    const window = asked.find(([text]) => text.includes("UNION ALL"));
    assert.ok(window, "one statement reads the window and the carried row");
    const [text, values] = window;
    assert.match(text, /day < \?::date ORDER BY day DESC LIMIT 1\)/);
    assert.match(
      text,
      /day >= \?::date AND day <= \?::date ORDER BY day LIMIT \?\)/,
    );
    assert.equal(
      text.match(/WHERE account = decode\(\?, 'hex'\)/g)?.length,
      2,
      "both arms read the (account, day) key",
    );
    assert.deepEqual(values, [
      ACCOUNT_HEX,
      "2026-09-05",
      ACCOUNT_HEX,
      "2026-09-05",
      "2026-12-04",
      BALANCE_HISTORY_ROW_CAP,
    ]);
    assert.equal(BALANCE_HISTORY_ROW_CAP, 366);
    const bounds = asked.find(([sql]) => sql.includes("AS account_first_day"));
    assert.ok(bounds);
    assert.match(bounds[0], /max\(day\).*WHERE account = decode/);
    assert.deepEqual(bounds[1], [
      "2026-12-04",
      "2026-09-05",
      "2026-12-04",
      ACCOUNT_HEX,
      ACCOUNT_HEX,
    ]);
    assert.ok(asked.indexOf(bounds) < asked.indexOf(window));
    assert.ok(
      asked.some(([sql]) =>
        /SELECT min\(day\)::text AS day FROM balance_days/.test(sql),
      ),
    );
  });

  test("the window holds its own days and the newest one before it", async () => {
    await insert(ACCOUNT_HEX, "2026-08-01", 1n * RAO);
    await insert(ACCOUNT_HEX, "2026-09-01", 2n * RAO);
    await insert(ACCOUNT_HEX, "2026-10-01", 3n * RAO);
    await insert(ACCOUNT_HEX, "2026-11-01", 4n * RAO);
    await insert(OTHER_HEX, "2026-10-15", 9n * RAO);
    const got = await createStateBalanceDaysStore({ query: run(db) }).read(
      ACCOUNT,
      "2026-09-05",
      "2026-12-04",
    );
    assert.deepEqual(
      got.rows.map((r) => [r.day, r.free, r.carried]),
      [
        ["2026-09-01", "2000000000", true],
        ["2026-10-01", "3000000000", false],
        ["2026-11-01", "4000000000", false],
      ],
    );
    // MIN(day) over every account, not this one.
    assert.equal(got.captured_from, "2026-08-01");
    assert.equal(got.account_first_day, "2026-08-01");
    assert.equal(got.account_last_day, "2026-11-01");
  });

  test("an account with no rows reads none; an empty table has no start", async () => {
    const store = createStateBalanceDaysStore({ query: run(db) });
    assert.deepEqual(await store.read(EMPTY, "2026-09-05", "2026-12-04"), {
      rows: [],
      account_first_day: null,
      account_last_day: null,
      captured_from: null,
    });
    await insert(OTHER_HEX, "2026-10-15", 1n);
    // Not cached while empty: the first row shows at once.
    assert.deepEqual(await store.read(EMPTY, "2026-09-05", "2026-12-04"), {
      rows: [],
      account_first_day: null,
      account_last_day: null,
      captured_from: "2026-10-15",
    });
  });

  test("only a seed and every intervening close certify the requested page", async () => {
    const store = createStateBalanceDaysStore({ query: run(db) });
    const since = "2026-02-17";
    const through = "2026-02-19";
    const page = async () =>
      buildAccountBalanceHistory(
        { ...(await store.read(EMPTY, since, through)), since, through },
        EMPTY,
      );
    const part = (day: number, seed: boolean, index = 0, count = 1) =>
      db.query(
        `INSERT INTO balance_close_parts
         VALUES ($1::date, $2, decode(repeat('ab', 32), 'hex'), $3, $4, $5, $6, 1,
                 decode(repeat('cd', 32), 'hex'))`,
        [
          `2026-02-${day}`,
          day,
          seed,
          index,
          count,
          index + 1 === count ? null : 1,
        ],
      );
    await insert(OTHER_HEX, "2026-02-15", 10n);
    await part(17, false);
    await part(18, false);
    await part(19, false);
    assert.equal((await page()).window_truncated, null);
    await part(15, true);
    assert.equal((await page()).window_truncated, null);
    await part(16, false, 0, 2);
    assert.equal((await page()).window_truncated, null);
    await part(16, false, 1, 2);
    const verified = await page();
    assert.equal(verified.window_truncated, false);
    assert.deepEqual(verified.points, []);
    assert.equal(verified.captured_from, "2026-02-15");
  });

  test("the start of the series is read at most once an hour", async () => {
    await insert(OTHER_HEX, "2026-10-15", 1n);
    let clock = NOW;
    let minReads = 0;
    const store = createStateBalanceDaysStore(
      {
        query: async <T>(text: string, values: unknown[] = []) => {
          if (text.includes("AS day FROM balance_days")) minReads += 1;
          return run(db)<T>(text, values);
        },
      },
      { now: () => clock },
    );
    await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    await insert(OTHER_HEX, "2026-07-01", 1n);
    clock += CAPTURED_FROM_TTL_MS - 1;
    const cached = await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    assert.equal(cached.captured_from, "2026-10-15");
    assert.equal(minReads, 1);
    clock += 1;
    const fresh = await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    assert.equal(fresh.captured_from, "2026-07-01");
    assert.equal(minReads, 2);
  });

  test("a committed close wins a race with the global minimum", async () => {
    await insert(OTHER_HEX, "2026-10-26", 1n);
    let release!: () => void;
    let scanned!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      scanned = resolve;
    });
    let scans = 0;
    const store = createStateBalanceDaysStore({
      query: async <T>(text: string, values: unknown[] = []) => {
        const result = await run(db)<T>(text, values);
        if (text.includes("AS day FROM balance_days")) {
          scans++;
          scanned();
          await pending;
        }
        return result;
      },
    });
    const first = store.read(EMPTY, "2026-10-01", "2026-11-01");
    await started;
    await insert(ACCOUNT_HEX, "2026-09-27", 42n);
    store.noteClose(Date.parse("2026-09-27T23:59:48.000Z"));
    store.noteClose(Date.parse("2026-10-01T23:59:48.000Z"));
    release();
    assert.equal((await first).captured_from, "2026-09-27");
    const page = await store.read(ACCOUNT, "2026-10-01", "2026-11-01");
    assert.equal(page.captured_from, "2026-09-27");
    assert.equal(page.account_first_day, "2026-09-27");
    const card = buildAccountBalanceHistory(
      { ...page, since: "2026-10-01", through: "2026-11-01" },
      ACCOUNT,
    );
    assert.equal(card.window_truncated, null);
    assert.equal(card.points[0]?.source_day, "2026-09-27");
    assert.equal(scans, 1);
  });

  test("a cold scan and an earlier account row each extend known coverage", async () => {
    await insert(OTHER_HEX, "2026-08-01", 1n);
    const store = createStateBalanceDaysStore({ query: run(db) });
    store.noteClose(Date.parse("2026-09-27T23:59:48Z"));
    const page = () => store.read(EMPTY, "2026-07-01", "2026-12-01");
    assert.equal((await page()).captured_from, "2026-08-01");
    // Another writer may have landed a close without notifying this store.
    await insert(ACCOUNT_HEX, "2026-07-25", 0n);
    const earlier = await store.read(ACCOUNT, "2026-07-01", "2026-07-03");
    assert.equal(earlier.rows.length, 0);
    assert.equal(earlier.captured_from, "2026-07-25");
    assert.equal((await page()).captured_from, "2026-07-25");
  });

  test("requests at an expiry share one read of the start, and a failed one is asked again", async () => {
    await insert(OTHER_HEX, "2026-10-15", 1n);
    let minReads = 0;
    let fail = true;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = createStateBalanceDaysStore({
      query: async <T>(text: string, values: unknown[] = []) => {
        if (text.includes("AS day FROM balance_days")) {
          minReads += 1;
          await gate;
          if (fail) throw new Error("state read failed");
        }
        return run(db)<T>(text, values);
      },
    });
    const overlapping = Array.from({ length: 5 }, () =>
      store.read(ACCOUNT, "2026-09-05", "2026-12-04"),
    );
    release();
    for (const result of await Promise.allSettled(overlapping))
      assert.equal(result.status, "rejected");
    assert.equal(minReads, 1);
    fail = false;
    const again = await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    assert.equal(again.captured_from, "2026-10-15");
    assert.equal(minReads, 2);
  });

  test("the store orders what the database returns: the carried row, then by day", async () => {
    const rows = [
      row("2026-10-02", "2"),
      row("2026-10-01", "1"),
      row("2026-08-01", "0", { carried: true }),
      row("2026-10-02", "3"),
    ];
    const store = createStateBalanceDaysStore({
      query: async <T>(text: string) =>
        (text.includes("UNION ALL") ? rows : [{ day: "2026-08-01" }]) as T[],
    });
    const got = await store.read(ACCOUNT, "2026-09-05", "2026-12-04");
    assert.deepEqual(
      got.rows.map((r) => [r.day, r.free]),
      [
        ["2026-08-01", "0"],
        ["2026-10-01", "1"],
        ["2026-10-02", "2"],
        ["2026-10-02", "3"],
      ],
    );
  });

  test("an address that is not one, or a malformed window, is refused before any read", async () => {
    let reads = 0;
    const store = createStateBalanceDaysStore({
      query: async <T>() => {
        reads += 1;
        return [] as T[];
      },
    });
    await assert.rejects(
      store.read(BAD, "2026-09-05", "2026-12-04"),
      /Invalid native balance history identity/,
    );
    await assert.rejects(
      store.read(ACCOUNT, "2026-12-05", "2026-12-04"),
      /Invalid native balance history window/,
    );
    await assert.rejects(
      store.read(ACCOUNT, "yesterday", "2026-12-04"),
      /Invalid native balance history window/,
    );
    assert.equal(reads, 0);
  });
});

describe("the window", () => {
  test("each published window ends today UTC and starts that many days back", () => {
    assert.deepEqual(balanceHistoryWindow("30d", NOW), {
      since: "2026-11-04",
      through: "2026-12-04",
    });
    assert.deepEqual(balanceHistoryWindow("365d", NOW), {
      since: "2025-12-04",
      through: "2026-12-04",
    });
    assert.equal(balanceHistoryWindow("7d", NOW), null);
    assert.equal(balanceHistoryWindow("constructor", NOW), null);
    assert.deepEqual(balanceHistoryWindow("30d", NOW, "2024-03-01"), {
      since: "2024-01-30",
      through: "2024-02-29",
    });
  });
});

describe("buildAccountBalanceHistory", () => {
  test("the carried row opens the window at its first day", () => {
    const data = buildAccountBalanceHistory(
      read([
        row("2026-08-20", "5000000000", { carried: true, block: "90" }),
        row("2026-10-01", "6000000000"),
      ]),
      ACCOUNT,
      { window: "90d" },
    );
    AccountBalanceHistoryArtifactSchema.parse(data);
    assert.deepEqual(
      data.points.map((p) => [p.day, p.free_tao, p.block_number, p.carried]),
      [
        ["2026-09-05", 5, 90, true],
        ["2026-10-01", 6, 100, false],
      ],
    );
    assert.equal(data.point_count, 2);
    assert.equal(data.oldest_day, "2026-09-05");
    assert.equal(data.newest_day, "2026-10-01");
    assert.equal(data.captured_from, "2026-08-01");
    assert.equal(data.window_truncated, null);
    assert.equal(data.degraded, undefined);
  });

  test("uses the table's first day rather than the account's first point", () => {
    const latePoint = row("2026-10-01", "6000000000");
    const atStart = buildAccountBalanceHistory(
      read([latePoint], { captured_from: "2026-09-05" }),
      ACCOUNT,
    );
    const afterStart = buildAccountBalanceHistory(
      read([latePoint], { captured_from: "2026-09-06" }),
      ACCOUNT,
    );
    assert.equal(atStart.window_truncated, null);
    assert.equal(afterStart.window_truncated, true);
    assert.equal(afterStart.captured_from, "2026-09-06");
    assert.equal(afterStart.oldest_day, "2026-10-01");
    assert.deepEqual(afterStart.points, atStart.points);
  });

  test("a row on the window's first day supersedes the carried one", () => {
    const data = buildAccountBalanceHistory(
      read([
        row("2026-08-20", "5000000000", { carried: true }),
        row("2026-09-05", "7000000000"),
      ]),
      ACCOUNT,
    );
    assert.deepEqual(
      data.points.map((p) => [p.day, p.free_tao, p.carried]),
      [["2026-09-05", 7, false]],
    );
  });

  test("only the carried row: the balance held all window", () => {
    const data = buildAccountBalanceHistory(
      read([row("2026-01-02", "1", { carried: true })]),
      ACCOUNT,
    );
    assert.equal(data.point_count, 1);
    assert.equal(data.points[0].carried, true);
    assert.equal(data.points[0].free_tao, 1e-9);
  });

  test("TAO is rao / 1e9, converted from exact rao, the total summed in rao", () => {
    // 2^53 + 1 rao free, 1 rao reserved: a Number sum would lose the last
    // rao, so the total is converted once from the bigint sum.
    const data = buildAccountBalanceHistory(
      read([
        row("2026-10-01", "9007199254740993", {
          reserved: "1",
          frozen: "21000000000000000",
        }),
      ]),
      ACCOUNT,
    );
    AccountBalanceHistoryArtifactSchema.parse(data);
    const [p] = data.points;
    assert.equal(p.free_tao, raoBigToTao(9_007_199_254_740_993n));
    assert.equal(p.free_rao, "9007199254740993");
    assert.equal(p.total_rao, "9007199254740994");
    assert.equal(p.reserved_rao, "1");
    assert.equal(p.frozen_rao, "21000000000000000");
    assert.equal(p.reserved_tao, 1e-9);
    assert.equal(p.frozen_tao, 21_000_000);
    assert.equal(p.total_tao, raoBigToTao(9_007_199_254_740_994n));
    assert.ok(Math.abs(p.total_tao - 9_007_199.254740994) < 1e-9);
    // The largest balance a bigint column holds still converts.
    const max = buildAccountBalanceHistory(
      read([row("2026-10-01", "9223372036854775807")]),
      ACCOUNT,
    ).points[0];
    assert.equal(max.free_tao, raoBigToTao(9_223_372_036_854_775_807n));
    // A double near 9.2e9 resolves about 2e-6, so the literal and the
    // tolerance stay within what a number can say.
    assert.ok(Math.abs(max.free_tao - 9_223_372_036.854776) < 1e-5);
  });

  test("legacy locks remain independent, including a carried opening", () => {
    const old = {
      ...row("2026-08-31", "14", { carried: true }),
      frozen: null,
      misc_frozen: "18446744073709551615",
      fee_frozen: "0",
      block_number: "3014339",
    };
    const data = buildAccountBalanceHistory(read([old]), ACCOUNT);
    AccountBalanceHistoryArtifactSchema.parse(data);
    const [p] = data.points;
    assert.equal(p.frozen_rao, null);
    assert.equal(p.frozen_tao, null);
    assert.equal(p.misc_frozen_rao, old.misc_frozen);
    assert.equal(p.fee_frozen_rao, "0");
    assert.equal(p.total_rao, "14");
    assert.equal(p.carried, true);
    for (const bad of [
      { misc_frozen: null },
      { fee_frozen: null },
      { block_number: "0" },
      { block_number: "3014340" },
      { frozen: "0" },
      { frozen: "0", misc_frozen: null },
      { frozen: "unknown" },
    ]) {
      const input = read([{ ...old, ...bad }]);
      assert.equal(buildAccountBalanceHistory(input, ACCOUNT).point_count, 0);
    }
  });

  test("a row that names no balance is dropped, not zeroed", () => {
    const data = buildAccountBalanceHistory(
      read([
        row("2026-10-01", "-5"),
        row("2026-10-02", "1.5"),
        row("2026-10-03", "10", { block: "x" }),
        row("2026-10-04", "10"),
      ]),
      ACCOUNT,
    );
    assert.deepEqual(
      data.points.map((p) => p.day),
      ["2026-10-04"],
    );
  });

  test("what a store should never hand the builder is dropped, not trusted", () => {
    // Rows that are not a list read as none, and a start that is not a day
    // is no start.
    const none = buildAccountBalanceHistory(
      { ...read([], { captured_from: "soon" }), rows: null as never },
      ACCOUNT,
    );
    assert.equal(none.point_count, 0);
    assert.equal(none.captured_from, null);
    assert.equal(none.window_truncated, null);
    assert.equal(none.window, null);
    // A numeric cell converts as its text does; rows arriving out of order
    // are sorted by day; a carried row that names no balance carries nothing.
    const data = buildAccountBalanceHistory(
      read([
        { ...row("2026-11-02", "0"), free: 3_000_000_000 as never },
        row("2026-10-01", "1000000000"),
        row("2026-11-02", "2000000000"),
        row("2026-09-01", "x", { carried: true }),
      ]),
      ACCOUNT,
    );
    assert.deepEqual(
      data.points.map((p) => [p.day, p.free_tao, p.carried]),
      [
        ["2026-10-01", 1, false],
        ["2026-11-02", 3, false],
        ["2026-11-02", 2, false],
      ],
    );
  });

  test("an empty read is an empty series, a measurement", () => {
    const data = buildAccountBalanceHistory(read([]), EMPTY, {
      window: "30d",
    });
    AccountBalanceHistoryArtifactSchema.parse(data);
    assert.equal(data.point_count, 0);
    assert.deepEqual(data.points, []);
    assert.equal(data.oldest_day, null);
    assert.equal(data.captured_from, "2026-08-01");
    assert.equal(data.degraded, undefined);
  });

  test("the decline says unavailable, with nothing counted", () => {
    const data = declineAccountBalanceHistory(ACCOUNT, { window: "90d" });
    AccountBalanceHistoryArtifactSchema.parse(data);
    assert.deepEqual(data.degraded, { reason: "unavailable" });
    assert.equal(data.point_count, null);
    assert.equal(data.captured_from, null);
    assert.equal(data.window_truncated, null);
    assert.deepEqual(data.points, []);
  });

  test("the schema is strict", () => {
    assert.throws(() =>
      AccountBalanceHistoryArtifactSchema.parse({
        ...declineAccountBalanceHistory(ACCOUNT),
        extra: 1,
      }),
    );
  });
});

describe("loadAccountBalanceHistory", () => {
  const ok: BalanceHistoryStore = {
    read: async () => ({ rows: [], captured_from: "2026-08-01" }),
  };

  test("no store bound declines", async () => {
    assert.equal(await loadAccountBalanceHistory({}, ACCOUNT), null);
    assert.equal(await loadAccountBalanceHistory(undefined, ACCOUNT), null);
  });

  test("a failing store declines", async () => {
    const failing: BalanceHistoryStore = {
      read: async () => {
        throw new Error("connection refused");
      },
    };
    assert.equal(
      await loadAccountBalanceHistory(
        { BALANCE_HISTORY_STORE: failing },
        ACCOUNT,
      ),
      null,
    );
  });

  test("an unpublished window declines without a read", async () => {
    let reads = 0;
    const counting: BalanceHistoryStore = {
      read: async (...args) => {
        reads += 1;
        return ok.read(...args);
      },
    };
    assert.equal(
      await loadAccountBalanceHistory(
        { BALANCE_HISTORY_STORE: counting },
        ACCOUNT,
        { window: "7d" },
      ),
      null,
    );
    assert.equal(reads, 0);
  });

  test("a reachable store answers with the window it read", async () => {
    let asked: string[] = [];
    const store: BalanceHistoryStore = {
      read: async (account, since, through) => {
        asked = [account, since, through];
        return ok.read(account, since, through);
      },
    };
    const got = await loadAccountBalanceHistory(
      { BALANCE_HISTORY_STORE: store },
      ACCOUNT,
      { window: "30d", nowMs: NOW },
    );
    assert.deepEqual(asked, [ACCOUNT, "2026-11-04", "2026-12-04"]);
    assert.deepEqual(got, {
      rows: [],
      captured_from: "2026-08-01",
      since: "2026-11-04",
      through: "2026-12-04",
    });
  });

  test("a store of the wrong shape is a configuration error", () => {
    assert.equal(selectedBalanceHistoryStore({}), null);
    assert.throws(
      () => selectedBalanceHistoryStore({ BALANCE_HISTORY_STORE: {} }),
      /Invalid native balance history store/,
    );
  });
});

describe("the route and MCP tool", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const boundEnv = () => ({
    BALANCE_HISTORY_STORE: createStateBalanceDaysStore({ query: run(db) }),
  });
  const get = (path: string, env: unknown = boundEnv()) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );
  const path = (account: string, query = "") =>
    `/api/v1/accounts/${account}/balance/history${query}`;

  test("UTC pages skip quiet years and visit each stored change once", async () => {
    await insert(ACCOUNT_HEX, "2021-01-10", 2n);
    await insert(ACCOUNT_HEX, "2024-01-30", 3n);
    await insert(ACCOUNT_HEX, "2024-02-29", 0n);
    await insert(ACCOUNT_HEX, "2024-03-01", 4n);
    const page = async (before: string) => {
      const res = await get(path(ACCOUNT, `?before=${before}&window=30d`));
      assert.equal(res.status, 200);
      return AccountBalanceHistoryArtifactSchema.parse(
        ((await res.json()) as Row).data,
      );
    };
    const first = await page("2024-04-02");
    assert.equal(first.since, "2024-03-02");
    assert.equal(first.through, "2024-04-01");
    assert.equal(first.account_first_day, "2021-01-10");
    assert.equal(first.account_last_day, "2024-03-01");
    assert.equal(first.points[0].carried, true);
    assert.equal(first.points[0].source_day, "2024-03-01");
    assert.equal(first.next_before, "2024-03-02");
    const second = await page(first.next_before);
    assert.equal(second.next_before, "2024-01-31");
    const third = await page(second.next_before);
    assert.equal(third.next_before, "2021-01-11");
    const final = await page(third.next_before);
    assert.equal(final.next_before, null);
    assert.deepEqual(
      [final, third, second, first]
        .flatMap((p) => p.points)
        .filter((p) => !p.carried)
        .map((p) => [p.source_day, p.total_rao]),
      [
        ["2021-01-10", "2"],
        ["2024-01-30", "3"],
        ["2024-02-29", "0"],
        ["2024-03-01", "4"],
      ],
    );
    const boundary = await page("2024-03-01");
    assert.equal(boundary.points[0].carried, false);
    assert.equal(boundary.next_before, "2021-01-11");
    const empty = await page("2021-01-10");
    assert.equal(empty.point_count, 0);
    assert.equal(empty.next_before, null);
    assert.equal(empty.window_truncated, true);
    for (const before of ["2025-02-29", "9999-12-31", "2024-03-01T00:00:00Z"])
      assert.equal((await get(path(ACCOUNT, `?before=${before}`))).status, 400);
  });

  async function insertGenesis() {
    const data = Buffer.alloc(32);
    data.writeBigUInt64LE(9_007_199_254_740_993n, 0);
    data.writeBigUInt64LE(2n, 8);
    data.writeBigUInt64LE(18_446_744_073_709_551_615n, 16);
    data.writeBigUInt64LE(9n, 24);
    await db.query(
      "INSERT INTO genesis_balances VALUES (decode($1, 'hex'), decode($2, 'hex')), " +
        "(decode($3, 'hex'), decode(repeat('00', 32), 'hex'))",
      [ACCOUNT_HEX, data.toString("hex"), OTHER_HEX],
    );
  }

  test("block zero is independent of every UTC page, including empty days", async () => {
    const history = async (account: string) => {
      const response = await get(path(account));
      return AccountBalanceHistoryArtifactSchema.parse(
        ((await response.json()) as Row).data,
      );
    };
    assert.equal((await history(ACCOUNT)).genesis, undefined);
    await insertGenesis();
    const card = await history(ACCOUNT);
    assert.deepEqual(card.genesis, {
      block_number: 0,
      block_hash: FINNEY_GENESIS_HASH,
      balance: {
        free_rao: "9007199254740993",
        reserved_rao: "2",
        total_rao: "9007199254740995",
        misc_frozen_rao: "18446744073709551615",
        fee_frozen_rao: "9",
      },
    });
    assert.equal(card.captured_from, null);
    assert.equal(card.next_before, null);
    assert.deepEqual(card.points, []);
    assert.equal((await history(EMPTY)).genesis?.balance, null);
    assert.equal(
      (await history(ss58(OTHER_HEX))).genesis?.balance?.total_rao,
      "0",
    );
  });

  test("GraphQL mirrors recorded days, empty pages and failures", async () => {
    await insertGenesis();
    await db.query(
      "INSERT INTO balance_days (account, day, free, reserved, frozen, " +
        "misc_frozen, fee_frozen, block_number) VALUES " +
        "(decode($1, 'hex'), '2023-03-20', 5, 0, NULL, 0, 0, 1554), " +
        "(decode($1, 'hex'), '2024-05-21', 9007199254740993, 0, NULL, " +
        "18446744073709551615, 11, 3008749)",
      [ACCOUNT_HEX],
    );
    const query = async (args: string, env: unknown = boundEnv()) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ account_balance_history(${args}) {
              schema_version ss58 window since through next_before
              account_first_day account_last_day captured_from window_truncated
              point_count oldest_day newest_day degraded { reason }
              genesis {
                block_number block_hash
                balance { free_rao reserved_rao total_rao misc_frozen_rao fee_frozen_rao }
              }
              points {
                day source_day free_rao reserved_rao frozen_rao total_rao
                misc_frozen_rao fee_frozen_rao
                free_tao reserved_tao frozen_tao total_tao block_number carried
              }
            } }`,
          }),
        }),
        env as Env,
      );
      return (await res.json()) as Row;
    };
    const address = `ss58: "${ACCOUNT}"`;
    for (const before of ["2024-05-22", "2023-03-20"]) {
      const answer = await query(
        `${address}, window: "30d", before: "${before}"`,
      );
      assert.equal(answer.errors, undefined);
      const rest = await get(path(ACCOUNT, `?window=30d&before=${before}`));
      assert.deepEqual((answer.data as Row).account_balance_history, {
        degraded: null,
        ...(((await rest.json()) as Row).data as Row),
      });
    }
    const decline = await query(address, {});
    assert.deepEqual(await query(`${address}, window: null`, {}), decline);
    assert.deepEqual((decline.data as Row).account_balance_history, {
      ...declineAccountBalanceHistory(ACCOUNT, { window: "90d" }),
      genesis: null,
    });
    for (const args of [
      `ss58: "${BAD}"`,
      `${address}, window: "7d"`,
      `${address}, before: "2025-02-29"`,
    ]) {
      const [error] = (await query(args)).errors as Row[];
      assert.equal((error.extensions as Row).code, "BAD_USER_INPUT");
    }
  });

  test("the route serves the days with the carried row first", async () => {
    await insert(ACCOUNT_HEX, daysAgo(200), 3n * RAO, { reserved: RAO });
    await insert(ACCOUNT_HEX, daysAgo(10), 5n * RAO, { block: 2_000 });
    const res = await get(path(ACCOUNT));
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    AccountBalanceHistoryArtifactSchema.parse(data);
    assert.equal(data.window, "90d");
    assert.equal(data.captured_from, daysAgo(200));
    const points = data.points as Row[];
    assert.deepEqual(
      points.map((p) => [p.day, p.total_tao, p.carried]),
      [
        [daysAgo(90), 4, true],
        [daysAgo(10), 5, false],
      ],
    );
    const year = (
      (await (await get(path(ACCOUNT, "?window=365d"))).json()) as Row
    ).data as Row;
    assert.equal(year.window_truncated, true);
    assert.deepEqual(
      (year.points as Row[]).map((p) => [p.day, p.carried]),
      [
        [daysAgo(200), false],
        [daysAgo(10), false],
      ],
    );
  });

  test("an account with no rows on a reachable store is an empty series", async () => {
    await insert(OTHER_HEX, daysAgo(40), 1n);
    const res = await get(path(EMPTY));
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.point_count, 0);
    assert.deepEqual(data.points, []);
    assert.equal(data.captured_from, daysAgo(40));
    assert.equal(data.window_truncated, true);
    assert.equal(data.degraded, undefined);
  });

  test("no store bound, or a failing one, is the decline", async () => {
    const failing = {
      BALANCE_HISTORY_STORE: {
        read: async () => {
          throw new Error("down");
        },
      },
    };
    for (const env of [{}, failing]) {
      const res = await get(path(ACCOUNT), env);
      assert.equal(res.status, 200);
      const data = ((await res.json()) as Row).data as Row;
      assert.deepEqual(data.degraded, { reason: "unavailable" });
      assert.equal(data.point_count, null);
      assert.deepEqual(data.points, []);
    }
  });

  test("a bad checksum is a 400, a bad window is a 400, testnet has no variant", async () => {
    const bad = await get(path(BAD));
    assert.equal(bad.status, 400);
    assert.equal(
      (((await bad.json()) as Row).error as Row).code,
      "invalid_ss58",
    );
    assert.equal((await get(path(ACCOUNT, "?window=7d"))).status, 400);
    assert.equal(
      (await get(`/api/v1/testnet/accounts/${ACCOUNT}/balance/history`, {}))
        .status,
      404,
    );
  });

  test("the handler refuses a malformed address or format itself, before any read", async () => {
    let reads = 0;
    const env = {
      BALANCE_HISTORY_STORE: {
        read: async () => {
          reads += 1;
          return { rows: [], captured_from: null };
        },
      },
    } as unknown as Env;
    const call = (account: string, query = "") => {
      const url = new URL(`https://api.metagraph.sh${path(account, query)}`);
      return handleAccountBalanceHistory(new Request(url), env, account, url);
    };
    const badAddress = await call("not-an-address");
    assert.equal(badAddress.status, 400);
    assert.equal(
      (((await badAddress.json()) as Row).error as Row).code,
      "invalid_ss58",
    );
    assert.equal((await call(ACCOUNT, "?format=xml")).status, 400);
    assert.equal(reads, 0);
  });

  test("a spent data budget is a 429 before any read", async () => {
    let limited = 0;
    let reads = 0;
    const env = {
      BALANCE_HISTORY_STORE: {
        read: async () => {
          reads += 1;
          return { rows: [], captured_from: null };
        },
      },
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    };
    assert.equal((await get(path(ACCOUNT), env)).status, 429);
    assert.equal(limited, 1);
    assert.equal(reads, 0);
    // A malformed address is refused without charging the budget.
    assert.equal((await get(path(BAD), env)).status, 400);
    assert.equal(limited, 1);
  });

  test("the MCP tool answers the same reading and refuses a bad address", async () => {
    await insert(ACCOUNT_HEX, daysAgo(5), 2n * RAO);
    const call = async (args: Row, env: unknown) => {
      const res = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_account_balance_history", arguments: args },
          }),
        }),
        { ...createLocalArtifactEnv(), ...(env as object) } as never,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      return ((await res.json()) as Row).result as Row;
    };
    const served = (await call({ ss58: ACCOUNT, window: "30d" }, boundEnv()))
      .structuredContent as Row;
    assert.equal(served.window, "30d");
    await insertGenesis();
    await insert(ACCOUNT_HEX, "2024-02-29", 3n);
    const older = await call(
      { ss58: ACCOUNT, before: "2024-03-01", window: "30d" },
      boundEnv(),
    );
    const rest = await get(path(ACCOUNT, "?window=30d&before=2024-03-01"));
    assert.deepEqual(
      older.structuredContent,
      ((await rest.json()) as Row).data,
    );
    const invalid = await call({ ss58: ACCOUNT, before: "bad" }, boundEnv());
    assert.equal(invalid.isError, true);
    assert.deepEqual(
      (served.points as Row[]).map((p) => [p.day, p.free_tao]),
      [[daysAgo(5), 2]],
    );
    const declined = (await call({ ss58: ACCOUNT }, {}))
      .structuredContent as Row;
    assert.equal(declined.window, "90d");
    assert.deepEqual(declined.degraded, { reason: "unavailable" });
    const refused = await call({ ss58: BAD }, boundEnv());
    assert.equal(refused.isError, true);
    assert.equal(
      ((refused.structuredContent as Row).error as Row).code,
      "invalid_params",
    );
  });
});

// The current balance /accounts/{ss58}/balance reads on mainnet, against the
// real migration: state.balances joined to the balances family's
// observation.
describe("createStateBalancesStore", () => {
  const OBSERVED_AT = "2026-12-04T14:00:00Z";

  async function observe(block = 7_000_000) {
    await db.query(
      "INSERT INTO observations (family, block_number, observed_at) " +
        "VALUES ('balances', $1, $2::timestamptz)",
      [block, OBSERVED_AT],
    );
  }

  async function balance(
    account: string,
    free: bigint,
    reserved: bigint,
    frozen: bigint,
  ) {
    await db.query(
      "INSERT INTO balances (account, free, reserved, frozen, block_number) " +
        "VALUES (decode($1, 'hex'), $2::bigint, $3::bigint, $4::bigint, 6999999)",
      [account, String(free), String(reserved), String(frozen)],
    );
  }

  test("reads the account's row at the family's newest whole observation", async () => {
    await observe();
    await balance(ACCOUNT_HEX, 5n * RAO, RAO, 2n);
    await balance(OTHER_HEX, 9n * RAO, 0n, 0n);
    const got = await createStateBalancesStore({ query: run(db) }).current(
      ACCOUNT,
    );
    assert.deepEqual(got, {
      observed_block: "7000000",
      observed_ms: String(Date.parse(OBSERVED_AT)),
      free: String(5n * RAO),
      reserved: String(RAO),
      frozen: "2",
    });
  });

  test("an account without a row reads as observed with null amounts", async () => {
    await observe();
    await balance(OTHER_HEX, 9n * RAO, 0n, 0n);
    const got = await createStateBalancesStore({ query: run(db) }).current(
      EMPTY,
    );
    assert.deepEqual(got, {
      observed_block: "7000000",
      observed_ms: String(Date.parse(OBSERVED_AT)),
      free: null,
      reserved: null,
      frozen: null,
    });
  });

  test("no whole balances pass is null, even with rows present", async () => {
    await balance(ACCOUNT_HEX, 5n * RAO, 0n, 0n);
    assert.equal(
      await createStateBalancesStore({ query: run(db) }).current(ACCOUNT),
      null,
    );
  });

  test("an invalid address is refused before any query", async () => {
    let queried = false;
    const store = createStateBalancesStore({
      query: async () => {
        queried = true;
        return [];
      },
    });
    await assert.rejects(store.current(BAD), /Invalid native balance identity/);
    assert.equal(queried, false);
  });

  test("several accounts are read at one observation, in the order asked", async () => {
    await observe();
    await balance(ACCOUNT_HEX, 5n * RAO, RAO, 2n);
    await balance(OTHER_HEX, 9n * RAO, 0n, 0n);
    const got = await createStateBalancesStore({
      query: run(db),
    }).currentMany([ss58(OTHER_HEX), EMPTY, ACCOUNT]);
    assert.deepEqual(got, {
      observed_block: "7000000",
      observed_ms: String(Date.parse(OBSERVED_AT)),
      balances: [
        { free: String(9n * RAO), reserved: "0", frozen: "0" },
        // No row: the chain holds no System.Account entry for the account.
        { free: null, reserved: null, frozen: null },
        { free: String(5n * RAO), reserved: String(RAO), frozen: "2" },
      ],
    });
  });

  test("several accounts with no whole pass are null, and a bad one is refused", async () => {
    await balance(ACCOUNT_HEX, 5n * RAO, 0n, 0n);
    const store = createStateBalancesStore({ query: run(db) });
    assert.equal(await store.currentMany([ACCOUNT, EMPTY]), null);
    let queried = false;
    const unread = createStateBalancesStore({
      query: async () => {
        queried = true;
        return [];
      },
    });
    await assert.rejects(
      unread.currentMany([ACCOUNT, BAD]),
      /Invalid native balance identity/,
    );
    assert.equal(queried, false);
  });
});
