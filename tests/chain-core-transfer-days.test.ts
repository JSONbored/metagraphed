// Native-TAO transfers per UTC day (src/chain-core-transfer-days.ts) on real
// SQL: PGlite with the chain core's migrations and 0105's transfer spans,
// filled for the rows held before them and kept by the trigger after, then
// read day by day and held to an independent fold of the fixture itself.
//
// The fixture's days are cut so each read path is exercised: day A starts on
// a span boundary and ends inside a span, day B lies wholly inside one span,
// day C starts and ends inside spans with a whole span between, day D holds
// blocks but no transfer, and the day before A is only partly covered.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import { loadAccountFunding } from "../src/chain-core-account-funding.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  KEEP_BELOW_HEAD,
  KEPT_ARTIFACT_KEY,
  KEPT_ARTIFACT_VERSION,
  KEPT_MAX,
  buildChainTransfersDaily,
  chainTransfersDailyDays,
  chainTransfersDailyWindow,
  keptArtifact,
  loadChainTransferDays,
  parseKeptArtifact,
  planTransferDays,
  readChainTransferDays,
  transferDayFloor,
  transferDayReads,
  transferDaysStatement,
  type ChainTransferDaysRead,
  type TransferDayCoverage,
  type TransferDayPlan,
  type TransferDayRange,
  type TransferDayTotals,
} from "../src/chain-core-transfer-days.ts";
import {
  CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT,
  CHAIN_TRANSFERS_DAILY_DAYS_MAX,
} from "../src/route-limits.ts";
import { ChainTransfersDailyArtifactSchema } from "../schemas-src/routes/chain-transfers-daily.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { parseRouteQuery, routeValue } from "../src/route-query.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { raoBigToTao } from "../src/lib/rao.ts";
import { handleRequest } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BEFORE = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
  "0068_chain_core_account_keys.sql",
];
const PAIRS = "0105_chain_core_transfer_pairs.sql";

const DAY = 86_400_000;
/** Midnights: day A (2026-10-02) through "today" (2026-10-06). */
const M1 = Date.parse("2026-10-02T00:00:00Z");
const M2 = M1 + DAY;
const M3 = M2 + DAY;
const M4 = M3 + DAY;
const M5 = M4 + DAY;
const NOW = M5 + 4 * 3_600_000;

/** Each day's first block. A's is a span boundary; B's and C's are not. */
const BASE = 9_700_990;
const A0 = 9_701_000;
const B0 = 9_702_200;
const C0 = 9_702_800;
const D0 = 9_704_960;
const E0 = 9_704_984;
const LAST = 9_704_986;

/** A block's own time: ten blocks of 2026-10-01 before A, then each day's
 * blocks spread evenly over its 86,400 s (1,200, 600, 2,160 and 24), then
 * three blocks of today. */
function timeOf(n: number): number {
  if (n < A0) return M1 - (A0 - n) * 360_000;
  if (n < B0) return M1 + (n - A0) * 72_000;
  if (n < C0) return M2 + (n - B0) * 144_000;
  if (n < D0) return M3 + (n - C0) * 40_000;
  if (n < E0) return M4 + (n - D0) * 3_600_000;
  return M5 + (n - E0) * 3_600_000;
}

const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const SENDERS = [1, 2, 3, 4, 5].map(key);
const RECIPIENTS = [11, 12, 13, 14].map(key);

type Transfer = {
  sender: string | null;
  recipient: string;
  rao: bigint | null;
};

/** Block n's transfers: n % 3 of them (none on day D); every 11th has no
 * amount and every 29th no sender; amounts are halves of a TAO. */
function transfersOf(n: number): Transfer[] {
  if (n >= D0 && n < E0) return [];
  const out: Transfer[] = [];
  for (let j = 0; j < n % 3; j += 1) {
    const m = n + j;
    out.push({
      sender: m % 29 === 0 ? null : SENDERS[m % SENDERS.length]!,
      recipient: RECIPIENTS[(n + 2 * j) % RECIPIENTS.length]!,
      rao: m % 11 === 0 ? null : BigInt(((m % 7) + 1) * 500_000_000),
    });
  }
  return out;
}

/** Block n's rows: its Timestamp.set, its transfers and a stake that is not
 * a transfer. */
function block(n: number): ChainCoreRows {
  const at = timeOf(n);
  const events: [string, string, Row][] = transfersOf(n).map((t) => [
    "Balances",
    "Transfer",
    {
      hotkey: t.sender,
      coldkey: t.recipient,
      amount_tao: t.rao === null ? null : String(Number(t.rao) / 1e9),
    },
  ]);
  events.push([
    "SubtensorModule",
    "StakeAdded",
    { hotkey: SENDERS[0], coldkey: RECIPIENTS[0], netuid: 1, amount_tao: "4" },
  ]);
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: hash(n * 10),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([{ name: "now", value: at }]),
        observed_at: at,
      },
    ],
    chainEventRows: events.map(([pallet, method], e) => ({
      block_number: n,
      event_index: e,
      pallet,
      method,
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: events.map(([, method, fields], e) => ({
      block_number: n,
      event_index: e,
      extrinsic_index: 0,
      event_kind: method,
      hotkey: null,
      coldkey: null,
      netuid: null,
      uid: null,
      amount_tao: null,
      alpha_amount: null,
      observed_at: at,
      ...fields,
    })),
  };
}

/** Blocks [from, to). */
function range(from: number, to: number): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let n = from; n < to; n += 1) {
    const one = block(n);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
    merged.chainEventRows.push(...one.chainEventRows);
    merged.accountEventRows.push(...one.accountEventRows);
  }
  return merged;
}

/** The expected row for one UTC day, folded from the fixture in JS. */
function expectedDay(midnight: number) {
  let count = 0;
  let rao = 0n;
  const senders = new Set<string>();
  const receivers = new Set<string>();
  for (let n = BASE; n <= LAST; n += 1) {
    const at = timeOf(n);
    if (at < midnight || at >= midnight + DAY) continue;
    for (const t of transfersOf(n)) {
      count += 1;
      if (t.rao !== null) rao += t.rao;
      if (t.sender !== null) senders.add(t.sender);
      receivers.add(t.recipient);
    }
  }
  return {
    date: new Date(midnight).toISOString().slice(0, 10),
    transfer_count: count,
    volume_tao: raoBigToTao(rao),
    unique_senders: senders.size,
    unique_receivers: receivers.size,
  };
}

let db: PGlite;
const statements: string[] = [];
let env: Row;

async function fillRecord() {
  return (
    await db.query<Row>(
      "SELECT first_block::text, pending_through::text FROM chain.transfer_pair_fill",
    )
  ).rows;
}

async function coverWhole() {
  await db.exec(`
    DELETE FROM chain.coverage;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${BASE}, ${LAST}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of BEFORE) await db.exec(sql(file));
  const core = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  });
  // Blocks held before the spans exist are the fill's to fold.
  for (let at = BASE; at < 9_702_500; at += 100)
    await core.write("finney", range(at, Math.min(at + 100, 9_702_500)));
  await db.exec(sql(PAIRS));
  for (let at = 9_702_500; at <= LAST; at += 100)
    await core.write("finney", range(at, Math.min(at + 100, LAST + 1)));
  for (let slices = 0; ; slices += 1) {
    const [record] = await fillRecord();
    if (!record || Number(record.pending_through) < Number(record.first_block))
      break;
    assert.ok(slices < 40, "the fill does not finish");
    await db.query("SELECT chain.fill_transfer_pairs()");
  }
  await coverWhole();
  const store = {
    query: async (text: string, values: unknown[] = []) => {
      statements.push(text);
      return (await db.query(toPositionalPlaceholders(text), values)).rows;
    },
  };
  env = { NATIVE_CHAIN_READ_STORE: { tables: [], store } };
}, 300_000);

afterAll(async () => {
  await db?.close();
});

afterEach(() => resetModuleState());

const loadAt = (days: number) => loadChainTransferDays(env, days, NOW);

describe("transfers per UTC day over the transfer spans", () => {
  test("funding looks behind the first inserted key on both sides of an indexed event", async () => {
    for (const address of [RECIPIENTS[0]!, SENDERS[0]!]) {
      // Both keys participate in a StakeAdded at BASE. A later first
      // insert or an earlier testnet block must not obscure that event.
      try {
        for (const [network, height] of [
          ["finney", LAST],
          ["testnet", 1],
        ] as const) {
          await db.query(
            "UPDATE chain.accounts SET first_network_id = $1, first_block = $2 WHERE ss58 = $3",
            [network, height, address],
          );
          const value = await loadAccountFunding(env, address);
          assert.ok(value);
          assert.equal(value.first_seen_block, BASE);
          assert.ok(
            value.first_funders.every((row) => row.first_block >= BASE),
          );
        }
      } finally {
        await db.query(
          "UPDATE chain.accounts SET first_network_id = 'finney', first_block = $1 WHERE ss58 = $2",
          [BASE, address],
        );
      }
    }
  });

  test("a multi-day fixture gives each day's exact totals, a covered day without transfers a zero row", async () => {
    statements.length = 0;
    const read: ChainTransferDaysRead | null = await loadAt(4);
    assert.ok(read);
    const built = buildChainTransfersDaily(read, 4, NOW);
    ChainTransfersDailyArtifactSchema.parse(built);
    assert.equal(built.first_day, "2026-10-02");
    assert.equal(built.last_day, "2026-10-05");
    assert.deepEqual(built.rows, [M1, M2, M3, M4].map(expectedDay));
    // Every day but D moved TAO, so the fold is not vacuous.
    for (const row of built.rows.slice(0, 3)) {
      assert.ok(row.transfer_count > 100, row.date);
      assert.ok(row.unique_senders === SENDERS.length, row.date);
      assert.ok(row.unique_receivers === RECIPIENTS.length, row.date);
    }
    assert.deepEqual(built.rows[3], {
      date: "2026-10-05",
      transfer_count: 0,
      volume_tao: 0,
      unique_senders: 0,
      unique_receivers: 0,
    });
    assert.equal(built.coverage_complete, true);
    assert.equal(built.day_count, 4);
    assert.equal(built.coverage_from_block, BASE);
    assert.equal(built.observed_at, new Date(timeOf(LAST)).toISOString());
    assert.equal(built.degraded, undefined);
    // Two statements: the midnights, then the days.
    assert.equal(statements.length, 2);
  });

  test("a held day is read once: a repeat read queries only the days ending near the head", async () => {
    statements.length = 0;
    const first = await loadAt(4);
    assert.equal(statements.length, 2);
    statements.length = 0;
    const second = await loadAt(4);
    assert.deepEqual(second, first);
    // A and B end far below the head and are kept; C ends 26 blocks below
    // it and D two, so they are read again, and only they.
    assert.ok(D0 + KEEP_BELOW_HEAD > LAST && B0 + KEEP_BELOW_HEAD <= LAST);
    assert.equal(statements.length, 2);
    assert.equal(statements[1]!.match(/\?::int, \?::bigint/g)?.length, 2);
    // A wider window reuses them too: only the day before A is new, and it
    // is not covered, so the read is C and D again.
    statements.length = 0;
    const wider = await loadAt(5);
    assert.ok(wider);
    assert.deepEqual(
      wider.rows.map((row) => row.index),
      [1, 2, 3, 4],
    );
    assert.equal(statements[1]!.match(/\?::int, \?::bigint/g)?.length, 2);
  });

  test("a day boundary inside a span is split by the account index, and no span row is counted twice", async () => {
    // Span 9702 holds groups that transferred on both sides of A's end.
    const straddling = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chain.transfer_pair_spans
       WHERE network_id = 'finney' AND span = 9702 AND first_block < ${B0} AND last_block >= ${B0}`,
    );
    assert.ok(straddling.rows[0]!.n > 0);

    const plan = planTransferDays([A0, B0, C0, D0, E0], {
      floor: BASE,
      head: LAST,
      pending: null,
    });
    assert.deepEqual(
      plan.days.map((day) => [day.index, day.firstSpan, day.endSpan]),
      [
        [0, 9701, 9702],
        [1, 9703, 9703],
        [2, 9703, 9704],
        [3, 9705, 9705],
      ],
    );
    // A's tail, all of B and C's head are the one span A's midnight falls
    // in; C's tail and D are the span C's falls in. Nothing else is read
    // per event.
    assert.deepEqual(plan.edges, [
      { from: 9_702_000, to: 9_703_000 },
      { from: 9_704_000, to: E0 },
    ]);
    assert.deepEqual(plan.spans, { from: 9701, to: 9704 });
    const statement = transferDaysStatement(plan);
    assert.equal(
      statement.text.split("FROM chain.account_events e").length - 1,
      2,
    );
    assert.ok(
      statement.text.includes(
        "t.network_id = ? AND t.span >= ? AND t.span < ?",
      ),
    );

    // The read gives what the rows fold to, day by day, in SQL too.
    const read = await loadAt(4);
    const folded = await db.query<Row>(
      `SELECT (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date::text AS date,
         count(*)::int AS transfer_count, COALESCE(sum(e.amount_rao), 0)::text AS rao,
         count(DISTINCT e.hotkey)::int AS unique_senders, count(DISTINCT e.coldkey)::int AS unique_receivers
       FROM chain.account_events e JOIN chain.blocks b
         ON b.network_id = e.network_id AND b.block_number = e.block_number
       WHERE e.network_id = 'finney' AND e.kind = ANY(chain.transfer_kinds())
         AND e.block_number >= ${A0} AND e.block_number < ${D0}
       GROUP BY 1 ORDER BY 1`,
    );
    const built = buildChainTransfersDaily(read, 4, NOW);
    assert.deepEqual(
      built.rows.slice(0, 3).map((row) => ({
        date: row.date,
        transfer_count: row.transfer_count,
        unique_senders: row.unique_senders,
        unique_receivers: row.unique_receivers,
      })),
      folded.rows.map((row) => ({
        date: row.date,
        transfer_count: row.transfer_count,
        unique_senders: row.unique_senders,
        unique_receivers: row.unique_receivers,
      })),
    );
    const totals: TransferDayTotals[] = read!.rows;
    assert.deepEqual(
      totals.slice(0, 3).map((row) => row.volume_rao.toString()),
      folded.rows.map((row) => row.rao),
    );
  });

  test("partial coverage omits the days it does not hold and says so, never zeroing them", async () => {
    // Asking for five days reaches 2026-10-01, whose blocks the core holds
    // only from 23:00.
    const five = buildChainTransfersDaily(await loadAt(5), 5, NOW);
    assert.equal(five.first_day, "2026-10-01");
    assert.equal(five.coverage_complete, false);
    assert.deepEqual(
      five.rows.map((row) => row.date),
      ["2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"],
    );

    try {
      // The account index's floor inside day B: A and B are not measured.
      await db.exec(
        "UPDATE chain.coverage SET complete_from = 9702500 WHERE family = 'account_events'",
      );
      const floor = buildChainTransfersDaily(await loadAt(4), 4, NOW);
      assert.equal(floor.coverage_complete, false);
      assert.equal(floor.coverage_from_block, 9_702_500);
      assert.deepEqual(floor.rows, [M3, M4].map(expectedDay));

      // The account index whole again, but the spans' fill still pending
      // inside day B: the spans do not hold A or B yet, so the floor is the
      // fill's and neither day is measured.
      await coverWhole();
      await db.exec(
        "UPDATE chain.transfer_pair_fill SET pending_through = 9702400",
      );
      const pending = buildChainTransfersDaily(await loadAt(4), 4, NOW);
      assert.equal(pending.coverage_complete, false);
      assert.equal(pending.coverage_from_block, 9_702_401);
      assert.deepEqual(
        pending.rows.map((row) => row.date),
        ["2026-10-04", "2026-10-05"],
      );
      await db.exec(
        "UPDATE chain.transfer_pair_fill SET pending_through = first_block - 1",
      );

      // The head short of D's last block: D is left out, not zeroed.
      await coverWhole();
      await db.exec(
        "UPDATE chain.coverage SET complete_through = 9704970 WHERE family = 'account_events'",
      );
      const head = buildChainTransfersDaily(await loadAt(4), 4, NOW);
      assert.equal(head.coverage_complete, false);
      assert.deepEqual(
        head.rows.map((row) => row.date),
        ["2026-10-02", "2026-10-03", "2026-10-04"],
      );
    } finally {
      await db.exec(
        "UPDATE chain.transfer_pair_fill SET pending_through = first_block - 1",
      );
      await coverWhole();
    }
  });

  test("no coverage at all reads nothing: the decline, not an empty measurement", async () => {
    try {
      await db.exec(
        "DELETE FROM chain.coverage WHERE family = 'account_events'",
      );
      assert.equal(await loadAt(4), null);
    } finally {
      await coverWhole();
    }
  });
});

describe("the plan's coverage rules", () => {
  const coverage: TransferDayCoverage = {
    floor: 1000,
    head: 9999,
    pending: null,
  };

  test("a day starting at the floor is not known to be whole; genesis is", () => {
    assert.deepEqual(
      planTransferDays([1000, 2000, 3000], coverage).days.map((d) => d.index),
      [1],
    );
    const genesis = { floor: 0, head: 9999, pending: null };
    assert.deepEqual(
      planTransferDays([0, 1500], genesis).days.map((d) => d.index),
      [0],
    );
  });

  test("a midnight past the newest block, or a day whose blocks are not indexed, is no row", () => {
    const plan = planTransferDays([2000, 4000, null], coverage);
    assert.deepEqual(
      plan.days.map((d) => d.index),
      [0],
    );
    const lagging = planTransferDays([2000, 4000, 10_500], coverage);
    assert.deepEqual(
      lagging.days.map((d) => d.index),
      [0],
    );
  });

  test("a day with no blocks is a covered zero day and adds no edge of its own", () => {
    const plan: TransferDayPlan = planTransferDays(
      [2500, 2500, 2600],
      coverage,
    );
    const [empty]: TransferDayRange[] = plan.days;
    assert.deepEqual(empty, {
      index: 0,
      from: 2500,
      to: 2500,
      firstSpan: 3,
      endSpan: 3,
    });
    // The one edge is the next day's, which holds no whole span.
    assert.deepEqual(plan.edges, [{ from: 2500, to: 2600 }]);
  });

  test("the floor rises above a pending fill", () => {
    assert.equal(transferDayFloor({ ...coverage, pending: 4321 }), 4322);
    assert.equal(transferDayFloor({ ...coverage, pending: 10 }), 1000);
    assert.equal(transferDayFloor(coverage), 1000);
  });

  test("the edges read at most 1,000 blocks a midnight", () => {
    // 30 days of 7,200 blocks, each midnight 437 blocks into a span.
    const bounds = Array.from({ length: 31 }, (_, i) => 5_000_437 + i * 7200);
    const plan = planTransferDays(bounds, {
      floor: 0,
      head: 10_000_000,
      pending: null,
    });
    assert.equal(plan.days.length, 30);
    const read = plan.edges.reduce((sum, e) => sum + (e.to - e.from), 0);
    assert.ok(read <= 1000 * 31, String(read));
    for (const edge of plan.edges) assert.ok(edge.to - edge.from <= 1000);
  });
});

describe("the decline and days", () => {
  test("no chain store, or a store that fails, declines cleanly", async () => {
    assert.equal(await loadChainTransferDays({}, 30, NOW), null);
    const failing = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async () => {
            throw new Error("connection refused");
          },
        },
      },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      assert.equal(await loadChainTransferDays(failing, 30, NOW), null);
    } finally {
      errors.mockRestore();
    }
    const declined = buildChainTransfersDaily(null, 30, NOW);
    ChainTransfersDailyArtifactSchema.parse(declined);
    assert.deepEqual(declined, {
      schema_version: 1,
      days: 30,
      first_day: "2026-09-06",
      last_day: "2026-10-05",
      observed_at: null,
      coverage_from_block: null,
      coverage_complete: null,
      day_count: null,
      rows: [],
      degraded: { reason: "unavailable" },
    });
  });

  test("a kept day skips the day statement, and the keep holds KEPT_MAX days, oldest use first out", async () => {
    let dayReads = 0;
    const storeFor = (from: number) => ({
      query: async (text: string) => {
        if (text.includes("generate_series(0,"))
          return [from, from + 1000].map((block, i) => ({
            i,
            first_block: String(block),
            floor: "0",
            head: "99999999",
            pending: null,
            head_ms: "1",
          }));
        dayReads += 1;
        return [
          {
            day: 0,
            transfer_count: "3",
            volume_rao: "1500000000",
            unique_senders: "2",
            unique_receivers: "1",
          },
        ];
      },
    });
    const read = (from: number) =>
      readChainTransferDays(storeFor(from) as never, 1, NOW);
    const held = await read(1_000);
    assert.equal(dayReads, 1);
    assert.deepEqual(await read(1_000), held);
    assert.equal(dayReads, 1);
    // KEPT_MAX more days, touching the first halfway so it is not the
    // oldest use: the second is the one pushed out.
    for (let n = 1; n <= KEPT_MAX; n += 1) {
      await read(1_000 + n * 1_000);
      if (n === KEPT_MAX / 2) await read(1_000);
    }
    assert.equal(dayReads, 1 + KEPT_MAX);
    await read(1_000);
    assert.equal(dayReads, 1 + KEPT_MAX);
    await read(2_000);
    assert.equal(dayReads, 2 + KEPT_MAX);
  });

  describe("the keep outlives the process (#13723)", () => {
    // One day [from, from + 1000) far below the head, counted 3 transfers.
    const counting = (from: number, head = "99999999") => {
      const counter = { dayReads: 0 };
      const store = {
        query: async (text: string) => {
          if (text.includes("generate_series(0,"))
            return [from, from + 1000].map((block, i) => ({
              i,
              first_block: String(block),
              floor: "0",
              head,
              pending: null,
              head_ms: "1",
            }));
          counter.dayReads += 1;
          return [
            {
              day: 0,
              transfer_count: "3",
              volume_rao: "1500000000",
              unique_senders: "2",
              unique_receivers: "1",
            },
          ];
        },
      };
      return { store: store as never, counter };
    };
    const memoryArtifacts = () => {
      const held = new Map<string, string>();
      const puts: string[] = [];
      return {
        held,
        puts,
        store: {
          get: async (key: string) =>
            held.has(key) ? (JSON.parse(held.get(key)!) as unknown) : null,
          put: async (key: string, payload: string) => {
            puts.push(key);
            held.set(key, payload);
          },
        },
      };
    };

    test("a restart reads the stored keep instead of counting the day again", async () => {
      const artifacts = memoryArtifacts();
      const first = counting(1_000);
      const held = await readChainTransferDays(
        first.store,
        1,
        NOW,
        artifacts.store,
      );
      assert.equal(first.counter.dayReads, 1);
      assert.deepEqual(artifacts.puts, [KEPT_ARTIFACT_KEY]);
      assert.deepEqual(JSON.parse(artifacts.held.get(KEPT_ARTIFACT_KEY)!), {
        version: KEPT_ARTIFACT_VERSION,
        days: [["1000:2000", 3, "1500000000", 2, 1]],
      });
      resetModuleState();
      const second = counting(1_000);
      assert.deepEqual(
        await readChainTransferDays(second.store, 1, NOW, artifacts.store),
        held,
      );
      assert.equal(second.counter.dayReads, 0);
      // A read that keeps nothing new writes nothing.
      assert.deepEqual(artifacts.puts, [KEPT_ARTIFACT_KEY]);
    });

    test("a day too near the head is neither kept nor stored", async () => {
      const artifacts = memoryArtifacts();
      const near = counting(1_000, String(2_000 + KEEP_BELOW_HEAD - 2));
      await readChainTransferDays(near.store, 1, NOW, artifacts.store);
      await readChainTransferDays(near.store, 1, NOW, artifacts.store);
      assert.equal(near.counter.dayReads, 2);
      assert.deepEqual(artifacts.puts, []);
    });

    test("a store that fails to read or write never fails the read", async () => {
      const broken = {
        get: async () => {
          throw new Error("down");
        },
        put: async () => {
          throw new Error("down");
        },
      };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { store, counter } = counting(1_000);
        const read = await readChainTransferDays(store, 1, NOW, broken);
        assert.equal(read?.rows[0]?.transfer_count, 3);
        assert.equal(counter.dayReads, 1);
        assert.equal(errors.mock.calls.length, 2);
      } finally {
        errors.mockRestore();
      }
    });

    test("a stored keep is read whole or not at all", () => {
      const day = ["1000:2000", 3, "1500000000", 2, 1];
      const keep = (days: unknown[], version = KEPT_ARTIFACT_VERSION) => ({
        version,
        days,
      });
      assert.equal(parseKeptArtifact(keep([day]))?.length, 1);
      for (const bad of [
        null,
        "keep",
        keep([day], KEPT_ARTIFACT_VERSION + 1),
        { version: KEPT_ARTIFACT_VERSION, days: "all" },
        keep([day, ["2000:1000", 3, "1", 2, 1]]),
        keep([day, ["2000:2000", 3, "1", 2, 1]]),
        keep([day, ["01:2000", 3, "1", 2, 1]]),
        keep([day, [1000, 3, "1", 2, 1]]),
        keep([day, ["1000:2000", -1, "1", 2, 1]]),
        keep([day, ["1000:2000", 1.5, "1", 2, 1]]),
        keep([day, ["1000:2000", 3, 1, 2, 1]]),
        keep([day, ["1000:2000", 3, "-1", 2, 1]]),
        keep([day, ["1000:2000", 3, "1", 2]]),
      ])
        assert.equal(parseKeptArtifact(bad), null, JSON.stringify(bad));
      // A keep longer than KEPT_MAX keeps its newest uses.
      const long = Array.from({ length: KEPT_MAX + 2 }, (_, n) => [
        `${n * 1000}:${n * 1000 + 1000}`,
        1,
        "1",
        1,
        1,
      ]);
      const parsed = parseKeptArtifact(keep(long))!;
      assert.equal(parsed.length, KEPT_MAX);
      assert.equal(parsed[0][0], "2000:3000");
    });

    test("a restore under the process's own days keeps KEPT_MAX, the stored oldest out", async () => {
      // This process keeps a day of its own before any store is bound.
      const own = counting(90_000_000);
      await readChainTransferDays(own.store, 1, NOW);
      assert.equal(own.counter.dayReads, 1);
      // The store holds KEPT_MAX other days.
      const artifacts = memoryArtifacts();
      artifacts.held.set(
        KEPT_ARTIFACT_KEY,
        JSON.stringify({
          version: KEPT_ARTIFACT_VERSION,
          days: Array.from({ length: KEPT_MAX }, (_, n) => [
            `${n * 1000 + 1000}:${n * 1000 + 2000}`,
            3,
            "1500000000",
            2,
            1,
          ]),
        }),
      );
      // The first read with the store restores it: the stored days go under
      // the process's own, and the oldest stored one is pushed out.
      const second = counting(2_000);
      await readChainTransferDays(second.store, 1, NOW, artifacts.store);
      assert.equal(second.counter.dayReads, 0);
      await readChainTransferDays(own.store, 1, NOW, artifacts.store);
      assert.equal(own.counter.dayReads, 1);
      const first = counting(1_000);
      await readChainTransferDays(first.store, 1, NOW, artifacts.store);
      assert.equal(first.counter.dayReads, 1);
    });

    test("an empty keep stores as an empty list of days", () => {
      assert.deepEqual(JSON.parse(keptArtifact()), {
        version: KEPT_ARTIFACT_VERSION,
        days: [],
      });
    });
  });

  test("a row for a day the read did not plan fails the read", async () => {
    const store = {
      query: async (text: string) =>
        text.includes("generate_series(0,")
          ? [0, 1].map((i) => ({
              i,
              first_block: String(2000 + i * 2000),
              floor: "0",
              head: "9999",
              pending: null,
              head_ms: "1",
            }))
          : [
              {
                day: 5,
                transfer_count: "0",
                volume_rao: "0",
                unique_senders: "0",
                unique_receivers: "0",
              },
            ],
    };
    await assert.rejects(
      readChainTransferDays(store as never, 1, NOW),
      /not a planned day: 5/,
    );
  });

  test("a planned day the store returns no row for fails the read", async () => {
    const store = {
      query: async (text: string) =>
        text.includes("generate_series(0,")
          ? [0, 1].map((i) => ({
              i,
              first_block: String(2000 + i * 2000),
              floor: "0",
              head: "9999",
              pending: null,
              head_ms: "1",
            }))
          : [],
    };
    await assert.rejects(
      readChainTransferDays(store as never, 1, NOW),
      /a planned day came back without its row/,
    );
  });

  test("the reads for a subset of days merge only adjacent edges", () => {
    const reads = transferDayReads([
      { index: 0, from: 1_500, to: 3_500, firstSpan: 2, endSpan: 3 },
      { index: 2, from: 5_500, to: 5_800, firstSpan: 6, endSpan: 6 },
    ]);
    assert.deepEqual(reads, {
      spans: { from: 2, to: 3 },
      edges: [
        { from: 1_500, to: 2_000 },
        { from: 3_000, to: 3_500 },
        { from: 5_500, to: 5_800 },
      ],
    });
  });

  test("a malformed row fails the read rather than inventing a number", async () => {
    const store = {
      query: async (text: string) =>
        text.includes("generate_series(0,")
          ? [
              {
                i: 0,
                first_block: "2000",
                floor: "0",
                head: "9999",
                pending: null,
                head_ms: "1",
              },
              {
                i: 1,
                first_block: "4000",
                floor: "0",
                head: "9999",
                pending: null,
                head_ms: "1",
              },
            ]
          : [
              {
                day: 0,
                transfer_count: "x",
                volume_rao: "0",
                unique_senders: "0",
                unique_receivers: "0",
              },
            ],
    };
    await assert.rejects(
      readChainTransferDays(store as never, 1, NOW),
      TypeError,
    );
  });

  test("days clamps into 1-90, the default for anything that is not a number of at least one", () => {
    assert.equal(CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT, 30);
    assert.equal(CHAIN_TRANSFERS_DAILY_DAYS_MAX, 90);
    assert.equal(chainTransfersDailyDays(undefined), 30);
    assert.equal(chainTransfersDailyDays(null), 30);
    assert.equal(chainTransfersDailyDays(0), 30);
    assert.equal(chainTransfersDailyDays(-5), 30);
    assert.equal(chainTransfersDailyDays(Number.NaN), 30);
    assert.equal(chainTransfersDailyDays("10"), 30);
    assert.equal(chainTransfersDailyDays(1.7), 1);
    assert.equal(chainTransfersDailyDays(45), 45);
    assert.equal(chainTransfersDailyDays(91), 90);
    assert.equal(chainTransfersDailyDays(1e9), 90);
    assert.deepEqual(chainTransfersDailyWindow(1, NOW), {
      firstMs: M4,
      firstDay: "2026-10-05",
      lastDay: "2026-10-05",
    });
  });

  test("REST validates days against the published bound", () => {
    const parse = (query: string) =>
      parseRouteQuery(
        new URL(
          `https://api.metagraph.sh/api/v1/chain/transfers/daily${query}`,
        ),
      );
    for (const bad of ["?days=0", "?days=91", "?days=abc", "?days=1.5"])
      assert.ok("error" in parse(bad), bad);
    const ok = parse("?days=45");
    assert.ok("query" in ok && ok.query.days === 45);
    assert.equal(
      routeValue<number>(
        new URL("https://api.metagraph.sh/api/v1/chain/transfers/daily"),
        "days",
      ),
      30,
    );
  });
});

describe("the REST route, MCP tool and GraphQL field", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, bound: Row = {}) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      { ...createLocalArtifactEnv(), ...bound } as unknown as Env,
      ctx,
    );

  test("no chain store is the schema-stable decline", async () => {
    const res = await get("/api/v1/chain/transfers/daily");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.deepEqual(data.degraded, { reason: "unavailable" });
    assert.equal(data.days, 30);
    assert.equal(data.day_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/chain/transfers/daily.json",
    );
  });

  test("the router serves the chain core's days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      const res = await get("/api/v1/chain/transfers/daily?days=4", env);
      assert.equal(res.status, 200);
      const data = ((await res.json()) as Row).data as Row;
      assert.equal(data.coverage_complete, true);
      assert.deepEqual(data.rows, [M1, M2, M3, M4].map(expectedDay));
    } finally {
      vi.useRealTimers();
    }
  });

  test("days outside 1-90 is a 400, and testnet has no variant", async () => {
    for (const query of ["?days=0", "?days=91", "?days=x"])
      assert.equal(
        (await get(`/api/v1/chain/transfers/daily${query}`)).status,
        400,
        query,
      );
    assert.equal(
      (await get("/api/v1/testnet/chain/transfers/daily")).status,
      404,
    );
  });

  test("a spent data budget is a 429 before any read", async () => {
    let reads = 0;
    const res = await get("/api/v1/chain/transfers/daily", {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async () => {
            reads += 1;
            return [];
          },
        },
      },
      DATA_RATE_LIMITER: {
        limit: () => Promise.resolve({ success: false }),
      },
    });
    assert.equal(res.status, 429);
    assert.equal(reads, 0);
  });

  test("get_chain_transfers_daily clamps an over-ceiling days and declines without a store", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp?catalog=full", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_chain_transfers_daily",
            arguments: { days: 500 },
          },
        }),
      }),
      {} as unknown as Env,
      {},
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.days, 90);
    assert.equal(data.day_count, null);
    assert.deepEqual(data.rows, []);
  });

  test("chain_transfers_daily resolves the decline, never a GraphQL error", async () => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query:
            "{ chain_transfers_daily(days: 7) { days day_count coverage_complete rows { date transfer_count } } }",
        }),
      }),
      createLocalArtifactEnv() as unknown as Env,
    );
    const body = (await res.json()) as Row;
    assert.equal(body.errors, undefined);
    assert.deepEqual((body.data as Row).chain_transfers_daily, {
      days: 7,
      day_count: null,
      coverage_complete: null,
      rows: [],
    });
  });
});
