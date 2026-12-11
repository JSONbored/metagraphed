// The live net_flow_* leg of /api/v1/accounts/top-holders (#9469).
//
// THE BUG THIS FILE EXISTS FOR is not "the field was null" -- it is that the
// route answered `?sort=net_flow_30d` in LEXICOGRAPHIC ss58 order while
// echoing `"sort": "net_flow_30d"` back to the caller. Verified live on
// 2026-08-05: 5C4jr9g..., 5C4stSN..., 5C4zv89..., 5C523K1... Every row's flow
// cell was null, so compareTopHoldersSort put them all in the non-number
// bucket and fell through to its ss58 tie-break. So the assertions below check
// the ORDER, not merely that a number came back -- a non-null field with the
// wrong ranking is the exact failure that shipped.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

// The HOLDINGS leg answers from the stake state seam since MET-7467; the module
// mock keeps any PostgreSQL client the module graph builds offline. See
// tests/helpers/pg-mock.ts for why the controller is built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  buildTopHoldersFlowRows,
  computeTopHoldersFlow,
  topHoldersFlowRows,
  TOP_HOLDERS_FLOW_LANE,
  TOP_HOLDERS_FLOW_PROJECTION_KEY,
  TOP_HOLDERS_FLOW_SORTS,
  TOP_HOLDERS_HOLDINGS_SORTS,
  TOP_HOLDERS_LIVE_SORTS,
  topHoldersArtifactSorts,
} from "../src/top-holders-flow-tier.ts";

const GENERATED_AT = Date.parse("2026-08-05T01:34:00.000Z");
/** The holdings leg's vintage, deliberately a DIFFERENT instant from the flow
 * lane's stamp -- that difference is the whole subject of #9632, and equal
 * fixtures would let a row carrying one stamp pass an assertion about the
 * other. */
const HOLDINGS_CAPTURED_AT = Date.parse("2026-08-05T00:50:48.000Z");

/** An aggregate row as the lakehouse hands it back. */
function aggregate(
  coldkey: string,
  flows: Partial<Record<string, number | null>>,
) {
  return { coldkey, ...flows };
}

/**
 * A holdings leg in the shape topHoldersHoldings returns.
 *
 * `sorts` defaults to whichever holdings columns the given cells actually
 * carry, which is the invariant the real leg maintains -- a leg that declared a
 * sort no row can rank would recreate the ss58-order defect this tier removes.
 */
function holdings(
  cells: Record<string, Record<string, number>>,
  sorts?: string[],
  /** The leg's own vintage -- the OLDEST input pass it rests on (#9632).
   * Distinct from GENERATED_AT by default so a test asserting one stamp cannot
   * pass by reading the other. */
  capturedAt: number = HOLDINGS_CAPTURED_AT,
) {
  const entries = Object.entries(cells);
  return {
    capturedAt,
    cells: new Map(entries),
    sorts:
      sorts ??
      ["free_tao", "delegated_tao", "total_tao"].filter((key) =>
        entries.some(([, cell]) => typeof cell[key] === "number"),
      ),
  };
}

/**
 * The store behind the holdings leg: the stake state seam, whose topHoldings
 * answers `rows` stamped with the leg's vintage, or null (not yet observed)
 * when `rows` is null. `seen` records each read, so a caller can prove a leg
 * was never consulted.
 */
function d1With(rows: unknown[] | null) {
  const seen: { cap: number }[] = [];
  const unused = async () => null;
  const env = {
    STAKE_STATE_STORE: {
      subnetHolders: unused,
      chainHolders: unused,
      validatorNominators: unused,
      accountPositions: unused,
      topHoldings: async (cap: number) => {
        seen.push({ cap });
        return rows === null
          ? null
          : { rows, capturedAt: HOLDINGS_CAPTURED_AT };
      },
    },
  } as unknown as Env;
  return { seen, env };
}

describe("buildTopHoldersFlowRows", () => {
  test("keeps the top N per sort key, as a union across keys", () => {
    const rows = buildTopHoldersFlowRows(
      [
        aggregate("5Top7", {
          net_flow_7d: 100,
          net_flow_30d: 1,
          net_flow_90d: 1,
        }),
        aggregate("5Top30", {
          net_flow_7d: 1,
          net_flow_30d: 100,
          net_flow_90d: 1,
        }),
        aggregate("5Top90", {
          net_flow_7d: 1,
          net_flow_30d: 1,
          net_flow_90d: 100,
        }),
        aggregate("5Never", {
          net_flow_7d: 0,
          net_flow_30d: 0,
          net_flow_90d: 0,
        }),
      ],
      GENERATED_AT,
      1,
    );
    // One row per key, unioned -- not one row total, and not all four.
    assert.deepEqual(rows.map((r) => r.ss58).sort(), [
      "5Top30",
      "5Top7",
      "5Top90",
    ]);
  });

  test("a coldkey whose every window is unreadable is dropped", () => {
    const rows = buildTopHoldersFlowRows(
      [
        aggregate("5Real", { net_flow_7d: 5 }),
        aggregate("5Junk", {
          net_flow_7d: null,
          net_flow_30d: Number.NaN,
          net_flow_90d: "",
        } as never),
      ],
      GENERATED_AT,
    );
    assert.deepEqual(
      rows.map((r) => r.ss58),
      ["5Real"],
    );
  });

  test("keeps a negative net flow -- an outflow is a measurement", () => {
    const [row] = buildTopHoldersFlowRows(
      [aggregate("5Out", { net_flow_30d: -4_812.5 })],
      GENERATED_AT,
    );
    assert.equal(row!.net_flow_30d, -4_812.5);
  });

  test("carries no holdings columns, so the reader reports them as null", () => {
    const [row] = buildTopHoldersFlowRows(
      [aggregate("5A", { net_flow_7d: 1 })],
      GENERATED_AT,
    );
    assert.equal("free_tao" in row!, false);
    assert.equal("delegated_tao" in row!, false);
    assert.equal(row!.captured_at, GENERATED_AT, "the LANE's stamp");
  });

  test("skips rows with no usable coldkey and tolerates a non-array input", () => {
    assert.deepEqual(buildTopHoldersFlowRows(null, GENERATED_AT), []);
    assert.deepEqual(
      buildTopHoldersFlowRows(
        [
          { coldkey: "", net_flow_7d: 1 },
          { coldkey: 7, net_flow_7d: 1 },
          {},
        ] as never,
        GENERATED_AT,
      ),
      [],
    );
  });

  test("is address-ordered, so two runs over the same accounts are byte-stable", () => {
    const rows = buildTopHoldersFlowRows(
      [
        aggregate("5C", { net_flow_7d: 1 }),
        aggregate("5A", { net_flow_7d: 3 }),
        aggregate("5B", { net_flow_7d: 2 }),
      ],
      GENERATED_AT,
    );
    assert.deepEqual(
      rows.map((r) => r.ss58),
      ["5A", "5B", "5C"],
    );
  });

  // The free_tao and net_flow populations are DISJOINT in production -- the
  // top free-balance accounts hold 5.4M TAO and delegate nothing -- so the
  // union has to keep both, not intersect them.
  test("unions the balance leaderboard with the flow one", () => {
    const rows = buildTopHoldersFlowRows(
      [aggregate("5Staker", { net_flow_7d: 500 })],
      GENERATED_AT,
      1,
      holdings({ "5Exchange": { free_tao: 5_448_995.869289362 } }),
    );
    assert.deepEqual(rows.map((r) => r.ss58).sort(), ["5Exchange", "5Staker"]);
    const exchange = rows.find((r) => r.ss58 === "5Exchange")!;
    assert.equal(exchange.free_tao, 5_448_995.869289362);
    // An account ranked only by balance has no flow figures, and says so with
    // absence rather than a zero.
    assert.equal("net_flow_7d" in exchange, false);
  });

  test("merges both legs onto one row when an account appears in each", () => {
    const [row] = buildTopHoldersFlowRows(
      [aggregate("5Both", { net_flow_30d: -12 })],
      GENERATED_AT,
      10,
      holdings({ "5Both": { free_tao: 42, delegated_tao: 8, total_tao: 50 } }),
    );
    assert.equal(row!.free_tao, 42);
    assert.equal(row!.delegated_tao, 8);
    assert.equal(row!.total_tao, 50);
    assert.equal(row!.net_flow_30d, -12);
    assert.equal(row!.captured_at, GENERATED_AT);
  });

  // Each holdings column becomes provable on its own day: free_tao needs a
  // complete account_balances pass, delegated_tao a complete hotkey_alpha one.
  // A leg proving only one must rank only that one.
  test("ranks only the holdings sorts the leg proved", () => {
    const rows = buildTopHoldersFlowRows(
      [aggregate("5Flow", { net_flow_7d: 1 })],
      GENERATED_AT,
      1,
      holdings({
        "5Pool": { delegated_tao: 81_185 },
        "5Tiny": { delegated_tao: 1 },
      }),
    );
    // delegated_tao ranked, so the larger of the two survives the cap of 1.
    assert.ok(rows.some((r) => r.ss58 === "5Pool"));
    assert.equal(
      rows.some((r) => r.ss58 === "5Tiny"),
      false,
    );
    // free_tao and total_tao were never proven, so no row carries either.
    assert.equal(
      JSON.stringify(rows).includes("free_tao"),
      false,
      "no free_tao column while its ledger is unproven",
    );
    assert.equal(JSON.stringify(rows).includes("total_tao"), false);
  });

  test("a null holdings leg leaves every holdings column out entirely", () => {
    const [row] = buildTopHoldersFlowRows(
      [aggregate("5A", { net_flow_7d: 1 })],
      GENERATED_AT,
      10,
      null,
    );
    assert.equal("free_tao" in row!, false);
    assert.equal("delegated_tao" in row!, false);
    assert.equal("total_tao" in row!, false);
  });

  test("ties inside a capped key break on ss58, not on insertion order", () => {
    const rows = buildTopHoldersFlowRows(
      [
        aggregate("5B", { net_flow_7d: 9 }),
        aggregate("5A", { net_flow_7d: 9 }),
      ],
      GENERATED_AT,
      1,
    );
    assert.deepEqual(
      rows.map((r) => r.ss58),
      ["5A"],
    );
  });
});

describe("topHoldersArtifactSorts", () => {
  // A body written by the flow-only lane (#9492) has no `sorts`. Reading it as
  // flow-only is what keeps a deploy landing before the next 01:34 tick
  // answering exactly what it answered yesterday.
  test("a body with no `sorts` is read as flow-only", () => {
    assert.deepEqual(topHoldersArtifactSorts({}), TOP_HOLDERS_FLOW_SORTS);
    assert.deepEqual(topHoldersArtifactSorts(null), TOP_HOLDERS_FLOW_SORTS);
  });

  test("a declared list is honoured, and unrecognised entries are dropped", () => {
    assert.deepEqual(
      topHoldersArtifactSorts({ sorts: ["free_tao", "net_flow_7d"] }),
      ["free_tao", "net_flow_7d"],
    );
    // Never rank on whatever a stored string asks for. total_tao IS a live
    // sort now (#9502), so the example has to be something no leg can ever
    // back -- otherwise this stops testing the drop.
    assert.deepEqual(
      topHoldersArtifactSorts({ sorts: ["reserved_tao", 7, null] }),
      [],
    );
    assert.deepEqual(
      topHoldersArtifactSorts({ sorts: ["total_tao", "made_up"] }),
      ["total_tao"],
    );
  });
});

describe("computeTopHoldersFlow", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw Error("HTTP forbidden");
      }),
    );
  });
  /** A chain core whose rollups answer `rows`, recording the accounts each
   * read names; `rolled: false` is rollups that do not answer yet. */
  function chainCore(rows: Record<string, unknown>[], rolled = true) {
    const named: unknown[] = [];
    const store = {
      async query(sql: string, values?: unknown[]) {
        if (sql.includes("chain.coverage"))
          return [{ rolled, whole_from: rolled ? "2000-01-01" : null }];
        named.push(values?.at(-1));
        return rows;
      },
    };
    return { named, env: { NATIVE_CHAIN_READ_STORE: { store } } };
  }
  test("with no holdings leg, the previous ranking stays", async () => {
    assert.equal(await computeTopHoldersFlow({} as Env), null);
    assert.equal(await computeTopHoldersFlow(d1With(null).env), null);
  });
  test("with the rollups unanswered, the holdings leg publishes the sorts it ranks alone", async () => {
    const before = Date.now();
    const body = await computeTopHoldersFlow(
      d1With([
        {
          ss58: "5Exchange",
          free_tao: 900,
          delegated_tao: 100,
          total_tao: 1000,
        },
      ]).env as Env,
    );
    assert.ok(body);
    assert.deepEqual(body.sorts, TOP_HOLDERS_HOLDINGS_SORTS);
    assert.equal(body.row_count, 1);
    assert.ok(Date.parse(body.generated_at as string) >= before);
    assert.ok(topHoldersFlowRows(body));
    // A partial holdings leg declares only the sort it can rank.
    const partial = await computeTopHoldersFlow(
      d1With([{ ss58: "5Exchange", free_tao: 900 }]).env as Env,
    );
    assert.deepEqual(partial?.sorts, ["free_tao"]);
  });
  test("the chain core's rollups fill the holdings leg's own accounts", async () => {
    const { env } = d1With([
      { ss58: "5Exchange", free_tao: 900, delegated_tao: 100, total_tao: 1000 },
      { ss58: "5Whale", free_tao: 10, delegated_tao: 2000, total_tao: 2010 },
    ]);
    const core = chainCore([
      { coldkey: "5Whale", net_flow_7d: 5, net_flow_30d: -3, net_flow_90d: 40 },
      {
        coldkey: "5Exchange",
        net_flow_7d: 0,
        net_flow_30d: 7,
        net_flow_90d: 7,
      },
    ]);
    const body = await computeTopHoldersFlow({
      ...(env as object),
      ...core.env,
    } as unknown as Env);
    assert.ok(body);
    // Keyed by the leg's set alone, in one statement.
    assert.deepEqual(core.named, ["5Exchange,5Whale"]);
    assert.deepEqual(body.sorts, TOP_HOLDERS_LIVE_SORTS);
    const rows = body.rows as Record<string, unknown>[];
    const whale = rows.find((row) => row.ss58 === "5Whale");
    assert.equal(whale?.net_flow_30d, -3);
    assert.equal(whale?.total_tao, 2010);
    // And with the rollups unanswered, the holdings sorts publish alone.
    const declined = await computeTopHoldersFlow({
      ...(env as object),
      ...chainCore([], false).env,
    } as unknown as Env);
    assert.deepEqual(declined?.sorts, TOP_HOLDERS_HOLDINGS_SORTS);
  });
  test("testnet never consults the mainnet balance ledger", async () => {
    const { env, seen } = d1With([{ ss58: "5Exchange", free_tao: 900 }]);
    assert.equal(await computeTopHoldersFlow(env as Env, "testnet"), null);
    assert.deepEqual(seen, []);
  });
  test("the lane declares the reader's artifact and compute", () => {
    assert.equal(
      TOP_HOLDERS_FLOW_LANE.artifactKey,
      TOP_HOLDERS_FLOW_PROJECTION_KEY,
    );
    assert.equal(TOP_HOLDERS_FLOW_LANE.compute, computeTopHoldersFlow);
  });
});
