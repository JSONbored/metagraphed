// The registration-cost series (src/subnet-burn-history.ts, #9402).
//
// Two properties carry the weight. A captured price of 0 is REAL -- netuid 76 reads a
// true zero and is the cheapest registration on the network -- so "no reading" must be
// an absent row rather than a zero one, or the series grows false bargains. And the
// capture must never be able to take down the cron it runs on, because a lane that
// fails loudly at the wrong moment costs more than a gap in a chart.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { handleRequest } from "../workers/api.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";
import {
  BURN_HISTORY_MAX_POINTS,
  BURN_HISTORY_WINDOWS,
  DEFAULT_BURN_HISTORY_WINDOW,
  buildSubnetBurnHistory,
  burnHistoryGeneratedAt,
  captureSubnetBurnHistory,
  loadSubnetBurnHistory,
  type BurnHistoryDb,
} from "../src/subnet-burn-history.ts";
import { SubnetBurnHistoryArtifactSchema } from "../schemas-src/routes/subnet-registration-cost.ts";

type Row = Record<string, unknown>;

const NOW = 1_785_800_000_000;

/** A store double recording every statement and its bound values. */
function fakeDb({ failBatch = false } = {}) {
  const calls: { sql: string; values: unknown[] }[] = [];
  const db = {
    async run(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      return { changes: 1 };
    },
    async query<T>(sql: string, values: unknown[] = []) {
      calls.push({ sql, values });
      return [] as T[];
    },
    async transaction(statements: { text: string; values?: unknown[] }[]) {
      if (failBatch) throw new Error("store: no such table");
      for (const stmt of statements) {
        calls.push({ sql: stmt.text, values: stmt.values ?? [] });
      }
      return statements.map(() => ({ changes: 1 }));
    },
  };
  return { db, calls };
}

function card(subnets: Array<{ netuid: number; burn_tao: number }>) {
  return async () => ({ schema_version: 1, subnets }) as Row;
}

describe("captureSubnetBurnHistory", () => {
  test("writes one row per subnet, all sharing the tick's stamp", async () => {
    // One observed_at for the whole batch: every price came from the same block, so
    // sharing the stamp is what makes a cross-subnet comparison at a point in time
    // meaningful rather than smeared across the write.
    const { db, calls } = fakeDb();
    const result = await captureSubnetBurnHistory({} as never, {
      db,
      now: () => NOW,
      load: card([
        { netuid: 0, burn_tao: 0.0005 },
        { netuid: 76, burn_tao: 0 },
      ]) as never,
    });
    assert.deepEqual(result, { ok: true, captured: 2, pruned: false });
    const inserts = calls.filter((c) => c.sql.startsWith("INSERT"));
    assert.equal(inserts.length, 2);
    assert.deepEqual(inserts[0].values, [0, NOW, 0.0005]);
    assert.deepEqual(inserts[1].values, [76, NOW, 0]);
    assert.equal(new Set(inserts.map((c) => c.values[1])).size, 1);
  });

  test("reports rows the batch WROTE, not rows it read (#10304)", async () => {
    // The lane spent 34h announcing `captured 129` on ticks that wrote one
    // row. A verdict that counts intent cannot see that, so it must count the
    // batch's own reported changes when the runner reports them.
    const db = {
      run: async () => ({ changes: 1 }),
      transaction: async () => [{ changes: 1 }, { changes: 0 }],
    } as unknown as BurnHistoryDb;
    const out = await captureSubnetBurnHistory({} as Env, {
      db,
      now: () => 1_700_000_000_000,
      load: async () =>
        ({
          subnets: [
            { netuid: 1, burn_tao: 0.5 },
            { netuid: 2, burn_tao: 0.5 },
          ],
        }) as never,
    });
    assert.equal(out.captured, 1, "two statements, one row actually written");
  });

  // The "runner that reports no changes" fallback retired with the D1 shape
  // (#10309): the owned store answers one { changes } per statement BY
  // CONTRACT (src/producer-store.ts), so "cannot count its own writes" is no
  // longer a constructable state and the fallback it excused is gone.

  test("a genuine zero price is recorded, not skipped", async () => {
    // netuid 76 is the cheapest registration on the network. Dropping it as falsy
    // would erase the best answer from the series it exists to provide.
    const { db, calls } = fakeDb();
    await captureSubnetBurnHistory({} as never, {
      db,
      now: () => NOW,
      load: card([{ netuid: 76, burn_tao: 0 }]) as never,
    });
    assert.deepEqual(
      calls.filter((c) => c.sql.startsWith("INSERT"))[0].values,
      [76, NOW, 0],
    );
  });

  test("an unreadable price is an ABSENT row, never a zero one", async () => {
    // The inverse of the rule above, and the reason it matters: writing 0 for
    // "unknown" would put a false bargain in the series that reads as measured.
    const { db, calls } = fakeDb();
    const result = await captureSubnetBurnHistory({} as never, {
      db,
      now: () => NOW,
      load: (async () => ({
        subnets: [
          { netuid: 1, burn_tao: null },
          { netuid: 2, burn_tao: "nope" },
          { netuid: -1, burn_tao: 5 },
          { netuid: 1.5, burn_tao: 5 },
          { netuid: 3, burn_tao: -1 },
          { netuid: 4, burn_tao: 0.25 },
        ],
      })) as never,
    });
    assert.equal(result.captured, 1);
    assert.deepEqual(
      calls.filter((c) => c.sql.startsWith("INSERT"))[0].values,
      [4, NOW, 0.25],
    );
  });

  test("the write is idempotent in a form BOTH engines accept", async () => {
    // Idempotence is still the requirement -- a retried tick at the same
    // millisecond must not be a primary-key error that fails the whole batch.
    // What changed is the spelling (#10172): this was `INSERT OR REPLACE`,
    // which is SQLite's alone and a SYNTAX ERROR in Postgres. The moment
    // subnet_burn_history became sole-store on Neon and producerStore handed
    // this lane a Postgres runner, every write failed -- silently, for five
    // hours, because the capture never throws and had no lane_health verdict.
    //
    // `ON CONFLICT ... DO UPDATE` is understood by both, so the assertion is
    // now that the statement is PORTABLE, not that it is D1's.
    const { db, calls } = fakeDb();
    await captureSubnetBurnHistory({} as never, {
      db,
      now: () => NOW,
      load: card([{ netuid: 1, burn_tao: 1 }]) as never,
    });
    assert.match(calls[0].sql, /^INSERT INTO /);
    assert.match(
      calls[0].sql,
      /ON CONFLICT \(netuid, observed_at\) DO UPDATE SET burn_tao = EXCLUDED\.burn_tao/,
    );
    assert.doesNotMatch(
      calls[0].sql,
      /INSERT\s+OR\s+REPLACE/i,
      "the SQLite-only spelling is back; Postgres rejects it outright",
    );
  });

  test("failed and successful captures never delete or replay", async () => {
    for (const failBatch of [true, false]) {
      const { db, calls } = fakeDb({ failBatch });
      let attempts = 0;
      const transaction = db.transaction;
      db.transaction = async (statements) => {
        attempts += 1;
        return transaction(statements);
      };
      const result = await captureSubnetBurnHistory({} as never, {
        db,
        now: () => NOW,
        load: card([{ netuid: 1, burn_tao: 1 }]) as never,
      });
      assert.equal(attempts, 1);
      assert.equal(result.ok, !failBatch);
      assert.equal(result.captured, failBatch ? 0 : 1);
      assert.equal(result.pruned, false);
      if (failBatch) assert.match(result.reason!, /^write_failed:/);
      assert.ok(calls.every((c) => c.sql.startsWith("INSERT")));
    }
  });

  test("missing or empty upstream reads never trigger expiry", async () => {
    for (const load of [
      card([]),
      async () => {
        throw new Error("unavailable");
      },
    ]) {
      const { db, calls } = fakeDb();
      const result = await captureSubnetBurnHistory({} as never, {
        db,
        now: () => NOW,
        load: load as never,
      });
      assert.equal(result.ok, false);
      assert.equal(result.pruned, false);
      assert.equal(calls.length, 0);
    }
  });

  test("a transaction alone can capture a measured zero", async () => {
    const { db } = fakeDb();
    const result = await captureSubnetBurnHistory({} as never, {
      db: { transaction: db.transaction },
      now: () => NOW,
      load: card([{ netuid: 1, burn_tao: 0 }]) as never,
    });
    assert.deepEqual(result, { ok: true, captured: 1, pruned: false });
  });

  test("a non-Error throw still produces a readable reason", async () => {
    // Nothing guarantees a rejected promise carries an Error. A bare String() on the
    // value keeps the reason readable instead of rendering "undefined".
    for (const [load, batch, expect] of [
      [
        async () => {
          throw "chain exploded";
        },
        false,
        /chain_read_failed: chain exploded/,
      ],
      [null, true, /write_failed: kaboom/],
    ] as const) {
      const db = batch
        ? {
            run: async () => ({ changes: 1 }),
            transaction: async () => {
              throw "kaboom";
            },
          }
        : fakeDb().db;
      const result = await captureSubnetBurnHistory({} as never, {
        db: db as never,
        now: () => NOW,
        load: (load ?? card([{ netuid: 1, burn_tao: 1 }])) as never,
      });
      assert.equal(result.ok, false);
      assert.match(String(result.reason), expect);
    }
  });

  test("a card with no subnets array is an empty read, not a crash", async () => {
    const { db } = fakeDb();
    const result = await captureSubnetBurnHistory({} as never, {
      db,
      now: () => NOW,
      load: (async () => ({ schema_version: 1 })) as never,
    });
    assert.equal(result.reason, "empty_read");
  });

  test("every failure is reported, never thrown", async () => {
    // A capture lane that could take down the cron it runs on would be worse than a
    // gap in the series.
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ db: null }, "no_store_binding"],
      [
        {
          db: fakeDb().db,
          load: async () => {
            throw new Error("chain down");
          },
        },
        "chain_read_failed",
      ],
      [{ db: fakeDb().db, load: card([]) }, "empty_read"],
      [
        {
          db: fakeDb({ failBatch: true }).db,
          load: card([{ netuid: 1, burn_tao: 1 }]),
        },
        "write_failed",
      ],
    ];
    for (const [opts, reason] of cases) {
      const result = await captureSubnetBurnHistory(
        {} as never,
        {
          now: () => NOW,
          ...(opts as object),
        } as never,
      );
      assert.equal(result.ok, false, reason);
      assert.equal(result.captured, 0);
      assert.match(String(result.reason), new RegExp(`^${reason}`));
    }
  });
});

describe("buildSubnetBurnHistory", () => {
  const POINTS = [
    { observed_at: NOW, burn_tao: 0.5 },
    { observed_at: NOW - 3_600_000, burn_tao: 0.25 },
    { observed_at: NOW - 7_200_000, burn_tao: 0.1 },
  ];

  test("reports the newest price and the movement across the window", () => {
    const c = buildSubnetBurnHistory(POINTS, 7, { window: "7d" });
    assert.equal(c.point_count, 3);
    assert.equal(
      c.captured_from,
      new Date(POINTS[2].observed_at).toISOString(),
    );
    assert.equal(c.captured_to, new Date(NOW).toISOString());
    assert.equal(c.window_truncated, null);
    assert.equal(c.current_burn_tao, 0.5);
    // 0.5 - 0.1, across the RETURNED window.
    assert.equal(c.change_tao, 0.4);
    // In percent: 0.1 -> 0.5 is +400%.
    assert.equal(c.change_pct, 400);
  });

  test("timed history carries a cursor and never invents a block", () => {
    const card = buildSubnetBurnHistory(POINTS, 7, { limit: 2, window: "all" });
    assert.equal(card.series, "timed");
    assert.equal(card.next_before, new Date(NOW - 3_600_000).toISOString());
    assert.equal((card.points as Row[])[0].block_number, null);
    assert.equal(buildSubnetBurnHistory(null, 7).series, null);
    assert.equal(buildSubnetBurnHistory([], 7).next_before, null);
  });

  test("only compare metagraph passes from one known registration", () => {
    const costs = (older: number | null) =>
      buildSubnetBurnHistory(
        [
          { ...POINTS[0], registered_at_block: 700 },
          { ...POINTS[1], registered_at_block: older },
        ],
        7,
        { series: "metagraph" },
      );
    assert.equal(costs(700).change_tao, 0.25);
    assert.equal(costs(70).change_tao, null);
    assert.equal(costs(null).change_pct, null);
    assert.equal(
      buildSubnetBurnHistory(POINTS, 7, { series: "metagraph" }).change_tao,
      null,
    );
  });

  test("an unreadable price cannot strand the next page", () => {
    const rows = [
      { observed_at: NOW, burn_tao: null },
      { observed_at: NOW - 1, burn_tao: 0 },
    ];
    const page = buildSubnetBurnHistory(rows, 7, { limit: 1 });
    assert.equal(page.point_count, 0);
    assert.equal(page.captured_from, null);
    assert.equal(page.next_before, new Date(NOW).toISOString());
    const unreadable = buildSubnetBurnHistory([null as never, ...rows], 7, {
      limit: 1,
    });
    assert.equal(unreadable.next_before, null);
  });

  test("an extra read row proves truncation without changing the points", () => {
    const rows = Array.from(
      { length: BURN_HISTORY_MAX_POINTS + 1 },
      (_, i) => ({
        observed_at: NOW - i * 15 * 60_000,
        burn_tao: 0.3,
      }),
    );
    const exact = buildSubnetBurnHistory(
      rows.slice(0, BURN_HISTORY_MAX_POINTS),
      7,
      { window: "30d" },
    );
    const capped = buildSubnetBurnHistory(rows, 7, { window: "30d" });
    assert.equal(exact.window_truncated, null);
    assert.equal(capped.window_truncated, true);
    assert.equal(capped.point_count, BURN_HISTORY_MAX_POINTS);
    assert.equal(capped.captured_from, exact.captured_from);
    assert.equal(capped.captured_to, exact.captured_to);
    assert.deepEqual(capped.points, exact.points);
    SubnetBurnHistoryArtifactSchema.parse(capped);
  });

  test("the series is dated by its newest point, and an empty one by nothing", () => {
    const c = buildSubnetBurnHistory(POINTS, 7, { window: "7d" });
    assert.equal(burnHistoryGeneratedAt(c), new Date(NOW).toISOString());
    assert.equal(
      burnHistoryGeneratedAt(buildSubnetBurnHistory([], 7, { window: "7d" })),
      null,
    );
    // A payload with no series at all is not dated either.
    assert.equal(burnHistoryGeneratedAt({}), null);
  });

  test("a single point has no change to report", () => {
    const c = buildSubnetBurnHistory([POINTS[0]], 7, { window: "24h" });
    assert.equal(c.current_burn_tao, 0.5);
    assert.equal(c.change_tao, null);
    assert.equal(c.change_pct, null);
  });

  test("a rise from zero has no percentage, and does not become Infinity", () => {
    // Infinity serializes to null with nothing to say why. An explicit null is the
    // same answer with the reason preserved in the schema's own description.
    const c = buildSubnetBurnHistory(
      [
        { observed_at: NOW, burn_tao: 0.5 },
        { observed_at: NOW - 1000, burn_tao: 0 },
      ],
      7,
    );
    assert.equal(c.change_tao, 0.5);
    assert.equal(c.change_pct, null);
  });

  test("a fall is reported as a negative change, not an absolute one", () => {
    const c = buildSubnetBurnHistory(
      [
        { observed_at: NOW, burn_tao: 0.1 },
        { observed_at: NOW - 1000, burn_tao: 0.5 },
      ],
      7,
    );
    assert.equal(c.change_tao, -0.4);
    assert.equal(c.change_pct, -80);
  });

  test("an empty series is a real answer, with nulls rather than zeroes", () => {
    // A subnet nobody has recorded yet has an unknown price, not a free one.
    for (const empty of [null, undefined, [], "nonsense"]) {
      const c = buildSubnetBurnHistory(empty as never, 7, { window: "7d" });
      assert.deepEqual(c.points, []);
      assert.equal(c.point_count, 0);
      assert.equal(c.captured_from, null);
      assert.equal(c.captured_to, null);
      assert.equal(c.window_truncated, null);
      assert.equal(c.current_burn_tao, null);
      assert.equal(c.change_tao, null);
      assert.equal(c.change_pct, null);
    }
  });

  test("unusable rows are dropped rather than shaped into nulls", () => {
    const c = buildSubnetBurnHistory(
      [
        { observed_at: NOW, burn_tao: 0.5 },
        { observed_at: null, burn_tao: 1 },
        { observed_at: 0, burn_tao: 1 },
        { observed_at: NOW - 1000, burn_tao: null },
        { observed_at: NOW, burn_tao: "nope" },
      ],
      7,
    );
    assert.equal(c.point_count, 1);
    assert.equal(c.captured_from, new Date(NOW).toISOString());
  });

  test("timestamps are serialized, not passed through as epoch integers", () => {
    const c = buildSubnetBurnHistory(POINTS, 7);
    assert.equal(
      (c.points as Row[])[0].observed_at,
      new Date(NOW).toISOString(),
    );
  });

  test("the card satisfies its published schema", () => {
    for (const rows of [POINTS, []]) {
      const parsed = SubnetBurnHistoryArtifactSchema.safeParse(
        buildSubnetBurnHistory(rows, 7, { window: "7d" }),
      );
      assert.equal(
        parsed.success,
        true,
        parsed.success ? "" : JSON.stringify(parsed.error.issues),
      );
    }
  });
});

test("the three readers agree on an exclusive finalized page", async () => {
  const before = new Date(NOW + 1).toISOString();
  const inputs: unknown[][] = [];
  const env = {
    ...createLocalArtifactEnv(),
    SUBNET_STATE_STORE: subnetStateStub({
      burnHistory: async (...args) => {
        inputs.push(args);
        return [0, 1].map((i) => ({
          observed_at: NOW - i * 12000,
          block_number: 9000 - i,
          epoch_block: 8900,
          registered_at_block: 7,
          burn_tao: i,
        }));
      },
    }),
  } as unknown as Env;
  const url = "https://api.metagraph.sh/api/v1/";
  const path = url + "subnets/7/burn/history";
  const args = {
    netuid: 7,
    series: "metagraph",
    window: "all",
    limit: 1,
    before,
  };
  const page = await handleRequest(
    new Request(path + "?window=all&limit=1&series=metagraph&before=" + before),
    env,
    {},
  );
  assert.equal(page.status, 200);
  const rest = SubnetBurnHistoryArtifactSchema.parse(
    ((await page.json()) as Row).data,
  );
  assert.equal(rest.series, "metagraph");
  assert.equal(rest.current_burn_tao, 0);
  assert.equal(rest.points[0]?.block_number, 9000);
  assert.equal(rest.next_before, new Date(NOW).toISOString());
  const tool = MCP_TOOLS.find((t) => t.name === "get_subnet_burn_history")!;
  assert.deepEqual(await tool.handler(args, { env } as never), rest);
  const response = await handleGraphQLRequest(
    new Request(url + "graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `{ subnet_burn_history(netuid:7,window:"all",limit:1,
          series:"metagraph",before:"${before}") {
          schema_version netuid window point_count series next_before
          captured_from captured_to window_truncated current_burn_tao
          change_tao change_pct points { observed_at block_number
          epoch_block registered_at_block burn_tao }
        } }`,
      }),
    }),
    env,
  );
  assert.deepEqual(await response.json(), {
    data: { subnet_burn_history: rest },
  });
  assert.deepEqual(inputs, Array(3).fill([7, 0, 2, NOW + 1]));
  await assert.rejects(
    async () => tool.handler({ ...args, before: "invalid" }, { env } as never),
    /Invalid registration cost page/,
  );
  assert.equal(
    (await handleRequest(new Request(path + "?limit=2001"), env, {})).status,
    400,
  );
  const fallback = await tool.handler({ netuid: 7 }, { env } as never);
  assert.equal((fallback as Row).window, "7d");
  assert.equal((fallback as Row).point_count, 2);
  const defaults = await handleGraphQLRequest(
    new Request(url + "graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `{
          omitted: subnet_burn_history(netuid:7) { window point_count }
          explicit: subnet_burn_history(netuid:7,limit:null) { window point_count }
        }`,
      }),
    }),
    env,
  );
  assert.deepEqual(await defaults.json(), {
    data: {
      omitted: { window: "7d", point_count: 2 },
      explicit: { window: "7d", point_count: 2 },
    },
  });
  assert.equal(inputs.at(-1)?.[2], BURN_HISTORY_MAX_POINTS + 1);
});

describe("loadSubnetBurnHistory", () => {
  test("reads newest-first, windowed, and bounded", async () => {
    const { db, calls } = fakeDb();
    await loadSubnetBurnHistory(db, 7, { windowDays: 7, now: () => NOW });
    const read = calls[0];
    assert.match(read.sql, /ORDER BY observed_at DESC/);
    assert.match(read.sql, /observed_at < \?.*LIMIT \?$/);
    assert.deepEqual(read.values, [
      7,
      NOW - 7 * 24 * 60 * 60 * 1000,
      NOW + 1,
      BURN_HISTORY_MAX_POINTS + 1,
    ]);
  });

  test("the exclusive cursor applies before the page limit", async () => {
    const { db, calls } = fakeDb();
    await loadSubnetBurnHistory(db, 7, {
      windowDays: null,
      limit: 2,
      before: new Date(NOW).toISOString(),
    });
    assert.deepEqual(calls[0].values, [7, 0, NOW, 3]);
  });

  test("a missing binding or failed read is null, not an empty series", async () => {
    // Null lets the caller keep "we could not read" distinct from "nothing recorded",
    // which are different answers to "is this subnet getting more expensive".
    assert.equal(
      await loadSubnetBurnHistory(null, 7, { windowDays: 7, now: () => NOW }),
      null,
    );
    const broken = {
      prepare() {
        throw new Error("D1_ERROR: no such table");
      },
    };
    assert.equal(
      await loadSubnetBurnHistory(broken as never, 7, {
        windowDays: 7,
        now: () => NOW,
      }),
      null,
    );
  });

  test("zero rows is an empty series, not null", async () => {
    // The D1 "no results key" case retired with the envelope (#10309): the
    // owned query() answers rows directly, so zero rows IS the empty array --
    // a real answer, distinct from the read failing, which is what null means
    // here (pinned above).
    const db = {
      query: async <T>() => [] as T[],
    };
    assert.deepEqual(
      await loadSubnetBurnHistory(db as never, 7, {
        windowDays: 7,
        now: () => NOW,
      }),
      { series: "timed", rows: [] },
    );
  });

  test("an out-of-range timestamp is dropped rather than throwing", () => {
    // A finite but absurd epoch would make `new Date()` produce an Invalid Date,
    // and `.toISOString()` on that throws -- taking down a whole series for one row.
    const c = buildSubnetBurnHistory(
      [
        { observed_at: 8.64e15 + 1, burn_tao: 1 },
        { observed_at: NOW, burn_tao: 2 },
      ],
      7,
    );
    assert.equal(c.point_count, 1);
    assert.equal(c.current_burn_tao, 2);
  });

  test("every published window maps to a real day count", () => {
    // The route rejects anything outside this map, so a window here with no days
    // would 400 a documented value.
    for (const [label, days] of Object.entries(BURN_HISTORY_WINDOWS)) {
      if (label === "all") assert.equal(days, null);
      else assert.ok(days != null && Number.isFinite(days) && days > 0, label);
    }
    assert.ok(BURN_HISTORY_WINDOWS[DEFAULT_BURN_HISTORY_WINDOW]);
  });
});
