// The extrinsic lanes' reads that no longer scan a whole window
// (src/chain-core-extrinsic-medians.ts, src/chain-core-extrinsic-signers.ts and
// loadChainCoreExtrinsicNewest), against the lanes' own statements over one
// fixture: the same card from both, before and after late writes to days
// already kept.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  test,
  vi,
} from "vitest";
import { buildChainFees, buildChainSigners } from "../src/chain-analytics.ts";
import {
  loadChainCoreExtrinsicMedians,
  mediansKeepArtifact,
  mediansKeepKey,
  MEDIANS_KEPT_MAX,
  MEDIANS_KEEP_VERSION,
  parseMediansKeep,
} from "../src/chain-core-extrinsic-medians.ts";
import { loadChainCoreExtrinsicNewest } from "../src/chain-core-extrinsic-days.ts";
import { loadChainCoreExtrinsicSigners } from "../src/chain-core-extrinsic-signers.ts";
import { chainCoreProjectionEnv } from "../src/chain-core-projection.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";

const DAY = 86_400_000;
/** Mid-day, so a 7-day window starts and ends inside a day. */
const NOW = Date.UTC(2026, 11, 14, 15, 30);
/** Blocks ten minutes apart ending at NOW: nine days of them. */
const STEP = 600_000;
const COUNT = 9 * 144;
const FIRST = 9_626_400;
const AT = (g: number) => NOW - (COUNT - 1 - g) * STEP;
const CUTOFF = NOW - 7 * DAY;
const TODAY = Math.floor(NOW / DAY);
/** A finished day of the window whose every fee is unknown. */
const NO_FEES = TODAY - 3;
/** The finished whole days of the 7-day window. */
const FINISHED = [6, 5, 4, 3, 2, 1].map((back) => TODAY - back);
/** The offset of a block two hours into a day. */
const inDay = (day: number) => Math.ceil((day * DAY - AT(0)) / STEP) + 12;

const DAY_READ = /^WITH r AS MATERIALIZED/;
const WINDOW_READ = /AS window_first/;

let db: PGlite;
/** Fails the read every new reader starts from, so the lanes' statements
 * answer. */
let rowsOnly = false;
let reads: { text: string; values: unknown[] }[] = [];
const store = {
  query: async <T>(text: string, values: unknown[] = []) => {
    if (rowsOnly && WINDOW_READ.test(text)) throw new Error("rows only");
    reads.push({ text, values });
    return (await db.query(toPositionalPlaceholders(text), values)).rows as T[];
  },
};
let stored = new Map<string, string>();
const artifacts = {
  get: async (key: string): Promise<unknown> =>
    JSON.parse(stored.get(key) ?? "null"),
  put: async (key: string, payload: string) => {
    stored.set(key, payload);
  },
};
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: { tables: [], store },
  GENERATED_ARTIFACT_STORE: artifacts,
};
const KEEP = mediansKeepKey("finney");
const keptDays = () => [
  ...parseMediansKeep(JSON.parse(stored.get(KEEP) ?? "null")).keys(),
];
const dayReads = () => reads.filter(({ text }) => DAY_READ.test(text)).length;

/** Extrinsics `from` up to `to` of every block in [low, high): a fifth
 * unsigned, the rest among twelve signers, some fees and tips unknown and the
 * rest any amount of rao, so no value is a round number of TAO. */
const extrinsicsSql = (low: number, high: number, from: number, to: number) =>
  "INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, success, fee_rao, tip_rao) " +
  `SELECT 'finney', ${FIRST} + g, i, ` +
  "CASE WHEN (g + i) % 5 = 0 THEN NULL ELSE (SELECT min(account) FROM chain.accounts) + (g * 7 + i * 3) % 12 END, true, " +
  `CASE WHEN (g + i) % 7 = 0 OR (${AT(0)} + g::bigint * ${STEP}) / ${DAY} = ${NO_FEES} THEN NULL ` +
  "ELSE abs(hashtext('fee' || g || ':' || i)) % 90000007 END, " +
  "CASE WHEN (g * 3 + i) % 4 = 0 THEN NULL ELSE abs(hashtext('tip' || g || ':' || i)) % 7000003 END " +
  `FROM generate_series(${low}, ${high - 1}) g, generate_series(${from}, ${to - 1}) i`;

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0119_chain_core_extrinsic_days.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${FIRST}, ${FIRST + COUNT});
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    SELECT decode(repeat(lpad(to_hex(n), 2, '0'), 32), 'hex'),
      repeat('5', 47) || chr(ascii('m') + n), 'finney', 0
    FROM generate_series(1, 12) n ORDER BY n;
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', ${FIRST} + g, decode(lpad(to_hex(${FIRST} + g), 64, '0'), 'hex'),
      497, to_timestamp((${AT(0)} + g::bigint * ${STEP}) / 1000.0), 5, 5, 0, 0, now()
    FROM generate_series(0, ${COUNT - 1}) g;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${FIRST}, ${FIRST + COUNT - 1}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
  await db.exec(extrinsicsSql(0, COUNT, 0, 5));
}, 120_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(() => {
  rowsOnly = false;
  reads = [];
  stored = new Map();
});
afterEach(() => {
  resetModuleState();
  vi.restoreAllMocks();
});

type Card = {
  windows: Record<string, Record<string, unknown>>;
};
async function card(name: string, rows: boolean): Promise<Card> {
  rowsOnly = rows;
  try {
    const scoped = await chainCoreProjectionEnv(
      env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    const lane = PROJECTION_LANES.find((one) => one.name === name)!;
    const body = await lane.compute(scoped!, "mainnet");
    assert.ok(body, `${name} gave no card`);
    return body as unknown as Card;
  } finally {
    rowsOnly = false;
  }
}

type Rows = Record<string, unknown>[];
/** The medians by day, exactly as the lane writes them. */
const medianRows = (body: Card) =>
  (body.windows["7d"]!.median_rows as Rows).toSorted((a, b) =>
    String(a.day).localeCompare(String(b.day)),
  );

/** The fee lane's card by the new reads and by the rows: the same medians to
 * the last bit, and the same served answer. Returns the medians. */
async function feesAgree() {
  const ours = await card("chain-fees", false);
  const theirs = await card("chain-fees", true);
  assert.deepEqual(Object.keys(ours.windows), ["7d"]);
  assert.deepEqual(medianRows(ours), medianRows(theirs));
  const served = (body: Card) =>
    buildChainFees({
      window: "7d",
      dailyRows: body.windows["7d"]!.daily_rows as Rows,
      medianRows: body.windows["7d"]!.median_rows as Rows,
      payerRows: body.windows["7d"]!.payer_rows as Rows,
    });
  assert.deepEqual(served(ours), served(theirs));
  assert.equal(
    ours.windows["7d"]!.newest_observed,
    theirs.windows["7d"]!.newest_observed,
  );
  return medianRows(ours);
}

describe("the fee lane's daily medians", () => {
  test("are the rows' own, and a second tick reads only the partial days", async () => {
    const first = await feesAgree();
    // The partial first day, six finished days and today.
    assert.equal(first.length, 8);
    // A day whose fees are all unknown has a tip median and no fee's.
    const label = new Date(NO_FEES * DAY).toISOString().slice(0, 10);
    const bare = first.find((row) => row.day === label)!;
    assert.deepEqual(Object.keys(bare).sort(), ["day", "median_tip_tao"]);
    assert.deepEqual(keptDays(), FINISHED);

    reads = [];
    const again = await card("chain-fees", false);
    assert.equal(dayReads(), 2);
    assert.deepEqual(medianRows(again), first);
  });

  test("follow a late block, a refill and a filled signer in days already kept", async () => {
    const before = await feesAgree();
    const [refilled, signed] = [FINISHED[1]!, FINISHED[4]!];

    // Rows that arrive for an old day, through the writer's own insert.
    await db.exec(extrinsicsSql(inDay(refilled), inDay(refilled) + 40, 5, 9));
    reads = [];
    const late = await feesAgree();
    assert.notDeepEqual(late, before);
    // The partial first day, today, and the one day that changed.
    assert.equal(dayReads(), 3);

    // A held extrinsic's signer filled in later, as src/chain-core-pg.ts
    // fills it: the row and its day's signed count in one transaction.
    await db.exec(`
      BEGIN;
      WITH filled AS (
        UPDATE chain.extrinsics SET signer = (SELECT min(account) FROM chain.accounts)
        WHERE network_id = 'finney' AND signer IS NULL
          AND block_number BETWEEN ${FIRST + inDay(signed)} AND ${FIRST + inDay(signed) + 60}
        RETURNING 1)
      UPDATE chain.extrinsic_days SET signed = signed + (SELECT count(*) FROM filled)
      WHERE network_id = 'finney' AND day = ${signed};
      COMMIT;`);
    reads = [];
    assert.notDeepEqual(await feesAgree(), late);
    assert.equal(dayReads(), 3);

    // And once read, they are kept again.
    reads = [];
    await card("chain-fees", false);
    assert.equal(dayReads(), 2);
  });

  test("never keep a day the rollup does not vouch for", async () => {
    const wrong = FINISHED[2]!;
    const shift = (by: number) =>
      db.exec(
        `UPDATE chain.extrinsic_days SET tip_rao = tip_rao + ${by} WHERE day = ${wrong}`,
      );
    await shift(1);
    try {
      const { median } = await medians();
      assert.equal(median.fee.length, 7);
      assert.deepEqual(
        keptDays(),
        FINISHED.filter((day) => day !== wrong),
      );
      reads = [];
      assert.deepEqual((await medians()).median, median);
      assert.equal(dayReads(), 3);
    } finally {
      await shift(-1);
    }
  });

  test("never keep a day that has not ended by the lane's time", async () => {
    const ended = (TODAY - 1) * DAY;
    await loadChainCoreExtrinsicMedians(env, "mainnet", CUTOFF, ended);
    assert.deepEqual(keptDays(), FINISHED.slice(0, -1));
  });

  test("answer the same with no keep, a broken one and one that cannot be written", async () => {
    const { median } = await medians();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async () => {
      throw new Error("down");
    };
    for (const GENERATED_ARTIFACT_STORE of [
      undefined,
      { ...artifacts, get: down },
      { ...artifacts, get: async () => null, put: down },
      { ...artifacts, get: async () => ({ version: 0, days: [] }) },
    ]) {
      reads = [];
      const read = await loadChainCoreExtrinsicMedians(
        { ...env, GENERATED_ARTIFACT_STORE },
        "mainnet",
        CUTOFF,
        NOW,
      );
      assert.deepEqual(read, median);
      assert.equal(dayReads(), 8);
    }
    assert.equal(errors.mock.calls.length, 1);
  });

  test("have no partial day where the window starts at midnight", async () => {
    const read = await loadChainCoreExtrinsicMedians(
      env,
      "mainnet",
      FINISHED[0]! * DAY,
      NOW,
    );
    assert.deepEqual(
      read!.tip.map((row) => row.day_index),
      [...FINISHED, TODAY],
    );
  });

  test("decline what the rollups cannot answer, and an unreadable day", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const load = (bound: unknown, cutoff = CUTOFF) =>
      loadChainCoreExtrinsicMedians(bound, "mainnet", cutoff, NOW);
    assert.equal(await load({}), null);
    assert.equal(await load(env, -1), null);
    // A fill still to reach the window's whole days.
    await db.exec(
      "INSERT INTO chain.extrinsic_day_fill (network_id, first_block, last_block, pending_through) " +
        `VALUES ('finney', ${FIRST}, ${FIRST + COUNT - 1}, ${FIRST + COUNT - 1})`,
    );
    try {
      assert.equal(await load(env), null);
      // The rows' own reads need no rollup, so they still answer.
      assert.ok(await loadChainCoreExtrinsicNewest(env, "mainnet", CUTOFF));
    } finally {
      await db.exec("DELETE FROM chain.extrinsic_day_fill");
    }
    const answering = (day: Rows, bounds: Rows) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) => {
            if (WINDOW_READ.test(text))
              return [
                { floor: 1, window_first: 2, whole_first: 2, untimed: false },
              ];
            if (DAY_READ.test(text)) return day;
            return text.includes("AS low") ? bounds : [];
          },
        },
      },
    });
    const bounds = [{ day: 1, low: 2, high: 3 }];
    const good = { held: "1:1:1:1", fee: 0.5, tip: null };
    assert.deepEqual(await load(answering([good], bounds)), {
      fee: [{ day_index: 1, median_value: 0.5 }],
      tip: [],
    });
    assert.equal(await load(answering([], bounds)), null);
    assert.equal(await load(answering([{ ...good, fee: "x" }], bounds)), null);
    assert.equal(await load(answering([{ ...good, tip: -1 }], bounds)), null);
    assert.equal(
      await load(answering([good], [{ day: 1, low: "x", high: 3 }])),
      null,
    );
  });
});

/** The window's medians by the new reader alone. */
async function medians() {
  const median = await loadChainCoreExtrinsicMedians(
    env,
    "mainnet",
    CUTOFF,
    NOW,
  );
  assert.ok(median);
  return { median };
}

describe("the medians' keep", () => {
  const day = { held: "4:3:20:5", fee: 0.25, tip: null };

  test("is stored newest days last, to its bound, and read back whole", () => {
    const kept = new Map<number, typeof day>();
    for (let i = 0; i < MEDIANS_KEPT_MAX + 2; i += 1) kept.set(900 - i, day);
    const read = parseMediansKeep(JSON.parse(mediansKeepArtifact(kept)));
    assert.equal(read.size, MEDIANS_KEPT_MAX);
    assert.equal([...read.keys()].at(-1), 900);
    assert.deepEqual(read.get(900), day);
  });

  test("is not read when it is another version or any part of it does not parse", () => {
    const good = [900, day.held, day.fee, day.tip];
    const parse = (days: unknown, version = MEDIANS_KEEP_VERSION) =>
      parseMediansKeep({ version, days }).size;
    assert.equal(parse([good]), 1);
    assert.equal(parse([good], MEDIANS_KEEP_VERSION + 1), 0);
    assert.equal(parse("days"), 0);
    for (const bad of [
      "day",
      ["900", day.held, 1, 1],
      [1.5, day.held, 1, 1],
      [900, 7, 1, 1],
      [900, day.held, "1", 1],
      [900, day.held, 1, Number.NaN],
    ])
      assert.equal(parse([good, bad]), 0);
    assert.equal(parseMediansKeep(undefined).size, 0);
    assert.equal(parseMediansKeep("keep").size, 0);
    assert.equal(parseMediansKeep(null).size, 0);
  });
});

describe("the signers lane", () => {
  const boards = (body: Card) =>
    body.windows["7d"]!.sorts as Record<"tx_count" | "total_fee_tao", Rows>;

  test("serves the rows' two leaderboards from one read of the window", async () => {
    const ours = await card("chain-signers", false);
    const scans = reads.filter(({ text }) => /GROUP BY x\.signer/.test(text));
    assert.equal(scans.length, 1);
    const theirs = await card("chain-signers", true);
    for (const sort of ["tx_count", "total_fee_tao"] as const) {
      const [mine, rows] = [boards(ours)[sort], boards(theirs)[sort]];
      assert.equal(mine.length, 12);
      assert.deepEqual(Object.keys(mine[0]!), Object.keys(rows[0]!));
      assert.deepEqual(
        buildChainSigners({ window: "7d", sort, rows: mine }),
        buildChainSigners({ window: "7d", sort, rows }),
      );
    }
    assert.equal(
      ours.windows["7d"]!.newest_observed,
      theirs.windows["7d"]!.newest_observed,
    );
  });

  test("cuts each order to the limit", async () => {
    const load = (limit: number) =>
      loadChainCoreExtrinsicSigners(env, "mainnet", CUTOFF, limit);
    const all = (await load(100))!;
    const three = (await load(3))!;
    assert.deepEqual(three.tx_count, all.tx_count.slice(0, 3));
    assert.deepEqual(three.total_fee_tao, all.total_fee_tao.slice(0, 3));
  });

  test("declines without a chain core and on a failed read", async () => {
    assert.equal(
      await loadChainCoreExtrinsicSigners({}, "mainnet", CUTOFF, 3),
      null,
    );
    assert.equal(
      await loadChainCoreExtrinsicNewest({}, "mainnet", CUTOFF),
      null,
    );
    rowsOnly = true;
    assert.equal(
      await loadChainCoreExtrinsicSigners(env, "mainnet", CUTOFF, 3),
      null,
    );
    assert.equal(
      await loadChainCoreExtrinsicNewest(env, "mainnet", CUTOFF),
      null,
    );
  });
});

test("the calls lane takes its newest time from the window's newest row", async () => {
  const ours = await card("chain-calls", false);
  assert.ok(!reads.some(({ text }) => text.includes("MAX(observed_at)")));
  assert.deepEqual(ours, await card("chain-calls", true));
  // An empty window has no newest row.
  assert.deepEqual(
    await loadChainCoreExtrinsicNewest(env, "mainnet", NOW + DAY),
    [],
  );
});
