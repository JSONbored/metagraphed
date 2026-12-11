// The all-tables freshness sweep (src/table-freshness-watchdog.ts, #9786).
//
// The migration-derived snapshot covers newly declared columns and tables in
// the same pull request that adds them. Every app relation must be classified,
// and every native read must name a column in the serving schema it uses.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import {
  actualStampRelations,
  actualStampSql,
  crossCheckSql,
  confirmRedirectedStale,
  crossCheckStamps,
  describeStaleTables,
  FRESHNESS_BATCH,
  freshnessSql,
  freshnessTables,
  parseFreshnessRows,
  runTableFreshnessWatchdog,
  staleTables,
  stampDivergences,
  sweepSource,
  TABLE_FRESHNESS,
  TABLE_FRESHNESS_LANE,
  type FreshnessExpectation,
} from "../src/table-freshness-watchdog.ts";
import {
  nativeMarketReadTables,
  nativeOpsReadTables,
  nativeReadTables,
} from "../src/read-store.ts";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
// Imported, not spelled as a literal: the registry cluster's `coveredBy` has to
// stay pinned to the lane the producer actually writes, so renaming that lane
// breaks this test instead of silently orphaning four tables (#10657).
import { REGISTRY_SYNC_LANE } from "../src/registry-sync-lane.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";

const HOUR = 60 * 60 * 1000;
const NOW = 1_785_800_000_000;

function fakeDb(
  byTable: Record<string, unknown>,
  failOn: string[] = [],
  // The cross-check asks a different shape -- `{t, cheap, actual}` rather than
  // `{t, mx}` -- so the fake has to answer it as a different statement, not as
  // the sweep with extra columns.
  crossCheck: Record<
    string,
    { cheap: number | null; actual: number | null }
  > = {},
) {
  const calls: string[] = [];
  const written: Record<string, unknown>[] = [];
  return {
    calls,
    written,
    db: {
      async query(sql: string) {
        calls.push(sql);
        if (failOn.some((f) => sql.includes(f))) {
          throw new Error("store: overloaded");
        }
        const names = [...sql.matchAll(/SELECT '(\w+)' AS t/g)].map(
          (m) => m[1],
        );
        if (sql.includes("AS cheap")) {
          return names.map((t) => ({
            t,
            cheap: crossCheck[t]?.cheap ?? null,
            actual: crossCheck[t]?.actual ?? null,
          }));
        }
        return names.map((t) => ({ t, mx: byTable[t] ?? null }));
      },
      // The verdict store's write: the same double answers the sweep's reads
      // and records the lane's own verdict.
      async insert(r: LaneHealthRecord) {
        written.push({
          lane: r.lane,
          verdict: r.verdict,
          age: r.age_ms,
          detail: r.detail,
        });
        return [];
      },
    },
  };
}

type SnapshotColumn = { schema: string; table: string; column: string };

function columnsByRelation(): Map<string, Set<string>> {
  const snapshot = JSON.parse(
    readFileSync(
      new URL("../generated/db/schema.json", import.meta.url),
      "utf8",
    ),
  ) as SnapshotColumn[];
  const columns = new Map<string, Set<string>>();
  for (const { schema, table, column } of snapshot) {
    const relation = `${schema}.${table}`;
    const names = columns.get(relation) ?? new Set<string>();
    names.add(column);
    columns.set(relation, names);
  }
  return columns;
}

function readSchema(relation: string): "app" | "market" | "ops" {
  if (NATIVE_SOURCE_RELATIONS.market.includes(relation)) return "market";
  if (NATIVE_SOURCE_RELATIONS.ops.includes(relation)) return "ops";
  return "app";
}

describe("TABLE_FRESHNESS coverage", () => {
  test("unserved basket storage generates only reads supported by its actual migration", async () => {
    const db = new PGlite();
    try {
      // The native schema the sweep runs against: the app tables 0020
      // creates and 0046 amends, read unqualified as the store reads them.
      for (const file of ["0020_root_basket.sql", "0046_root_basket_v490.sql"])
        await db.exec(
          readFileSync(path.join("migrations/postgres", file), "utf8"),
        );
      await db.exec("SET search_path TO app");
      const spec = Object.fromEntries(
        Object.entries(TABLE_FRESHNESS).filter(([table]) =>
          table.startsWith("root_basket_"),
        ),
      );
      const swept = freshnessTables().filter((table) => table in spec);
      // A redirected stamp also reads the child's own column in the hourly
      // cross-check. The migration, not a SQL-shaped mock, proves both reads.
      await db.query(freshnessSql(swept, spec));
      const crossCheck = crossCheckSql(spec);
      if (crossCheck) await db.query(crossCheck);
      assert.deepEqual(swept, [
        "root_basket_capture_completions",
        "root_basket_captures",
      ]);
    } finally {
      await db.close();
    }
  });

  test("every app relation in the PostgreSQL snapshot is classified", () => {
    const app = [...columnsByRelation().keys()]
      .filter((name) => name.startsWith("app."))
      .map((name) => name.slice("app.".length));
    assert.ok(
      app.includes("lane_health"),
      "the snapshot must hold app relations",
    );
    assert.deepEqual(
      app.filter((table) => !Object.hasOwn(TABLE_FRESHNESS, table)),
      [],
      "every app relation needs a freshness classification",
    );
  });

  test("the native sweep reads existing relations and stamp columns", () => {
    const columns = columnsByRelation();
    const missing: string[] = [];
    for (const [table, expectation] of Object.entries(TABLE_FRESHNESS)) {
      const source = sweepSource(table, expectation, true);
      const relation = `${readSchema(source.from)}.${source.from}`;
      const known = columns.get(relation);
      if (!known) {
        missing.push(relation);
      } else if (expectation.column && !known.has(expectation.column)) {
        missing.push(`${relation}.${expectation.column}`);
      }

      if (expectation.stampFrom) {
        for (const actualTable of actualStampRelations(table, true)) {
          const actual = `app.${actualTable}`;
          if (!columns.has(actual)) missing.push(actual);
        }
      }
    }
    assert.deepEqual(
      missing,
      [],
      "freshness reads must resolve against PostgreSQL",
    );
  });

  test("every entry gives a reason, and a threshold or an explicit null", () => {
    for (const [table, e] of Object.entries(TABLE_FRESHNESS)) {
      assert.ok(e.reason.length > 8, `${table} has no real reason`);
      assert.ok(
        e.maxAgeMs === null || e.maxAgeMs > 0,
        `${table}'s maxAgeMs must be a positive number or null`,
      );
      if (e.column === "") {
        assert.equal(
          e.maxAgeMs,
          null,
          `${table} has no timestamp column, so it cannot have a threshold`,
        );
      }
    }
  });

  // WHAT REPLACED "the registry cluster is NOT exempted" (#10657).
  //
  // That test required these three to keep a time bound, because #9779 was a
  // live outage and classifying them `null` to keep the lane green is exactly
  // what a watchdog must never do. Both halves of its premise have since
  // changed: #9779 is closed completed (2026-08-08), and its own closing ask --
  // a lane_health lane for the cluster -- was built. The 48h bound meanwhile
  // measured time since the last registry CHANGE, so a quiet registry breached
  // it with nothing wrong.
  //
  // The protection has to survive that, or this is just the exemption the old
  // test forbade with a nicer comment. So the invariant moves rather than
  // disappearing: a registry-cluster table may drop its bound ONLY by naming
  // the lane that answers the question instead, and that name is checked
  // against the producer's own exported constant -- not a string literal that
  // could rot the way `knownIssue: "#9779"` did.
  test("the registry cluster names its covering lane instead of a bound", () => {
    for (const table of [
      "subnets",
      "surfaces",
      "providers",
      "surface_history",
    ]) {
      const e = TABLE_FRESHNESS[table];
      assert.equal(
        e.maxAgeMs,
        null,
        `${table}: a change-driven producer cannot carry a time bound`,
      );
      assert.equal(
        e.coveredBy,
        REGISTRY_SYNC_LANE,
        `${table} must name the lane that carries its liveness`,
      );
      // The dead citation this issue was about. #9779 is closed; pointing at it
      // sent readers to a completed fix with no explanation for 57.2h.
      assert.equal(
        e.knownIssue,
        undefined,
        `${table} should not cite a closed issue`,
      );
    }
  });

  test("no table drops its bound without naming a covering lane", () => {
    // The general form, so a future `maxAgeMs: null` cannot quietly mean
    // "silenced". Either staleness is genuinely meaningless here -- the
    // signup-driven and append-on-change tables, which say so in `reason` --
    // or something else is watching and this says which.
    for (const [table, e] of Object.entries(TABLE_FRESHNESS)) {
      if (e.coveredBy === undefined) continue;
      assert.equal(
        e.maxAgeMs,
        null,
        `${table}: coveredBy is only meaningful without a bound`,
      );
      assert.ok(
        e.reason.length > 0,
        `${table}: a redirected table still owes a reason`,
      );
    }
  });
});

describe("freshnessSql", () => {
  test("asks a batch in one statement", () => {
    // Two tables that read themselves, so this stays a test about BATCHING.
    // The redirect has its own tests below.
    assert.equal(
      freshnessSql(["tao_usd_index", "lane_health"]),
      "SELECT 'tao_usd_index' AS t, CAST(MAX(observed_at) AS TEXT) AS mx FROM tao_usd_index UNION ALL " +
        "SELECT 'lane_health' AS t, CAST(MAX(checked_at) AS TEXT) AS mx FROM lane_health",
    );
  });

  test("a stampFrom entry reads its companion but keeps its own label", () => {
    // The label is what every downstream map keys on -- staleTables, the
    // verdict and the alarm text all look up `neurons`. Only the FROM moves.
    assert.equal(
      freshnessSql(["neurons"]),
      "SELECT 'neurons' AS t, CAST(MAX(captured_at) AS TEXT) AS mx FROM neurons_passes",
    );
  });

  test("the metagraph family all redirect to the one pass table", () => {
    // One 15-minute pass writes all three from the same clock read, so three
    // scans of 19 MB + 486 MB + 497 MB collapse to one read of 88 kB.
    for (const t of ["neurons", "neuron_daily", "account_position_daily"]) {
      assert.match(
        freshnessSql([t]),
        /FROM neurons_passes$/,
        `${t} should read the pass table`,
      );
    }
  });

  test("every stampFrom names a table that is itself swept", () => {
    // A redirect target that nothing watches would be a blind spot one level
    // down: the sweep would trust a stamp from a table it never checks.
    const swept = new Set(freshnessTables());
    for (const [table, entry] of Object.entries(TABLE_FRESHNESS)) {
      if (!entry.stampFrom) continue;
      assert.ok(
        swept.has(entry.stampFrom),
        `${table} redirects to ${entry.stampFrom}, which is not swept itself`,
      );
    }
  });

  test("the cross-check asks for both numbers, per redirected table", () => {
    const spec: Record<string, FreshnessExpectation> = {
      big: {
        column: "captured_at",
        kind: "ms",
        maxAgeMs: HOUR,
        reason: "x",
        stampFrom: "big_passes",
      },
      plain: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "y" },
    };
    assert.equal(
      crossCheckSql(spec),
      "SELECT 'big' AS t, (SELECT MAX(captured_at) FROM big_passes) AS cheap, " +
        "(SELECT MAX(captured_at) FROM big) AS actual",
    );
  });

  test("a table with no stampFrom is not cross-checked", () => {
    // It reads itself, so there is nothing to disagree with.
    const spec: Record<string, FreshnessExpectation> = {
      plain: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "y" },
    };
    assert.equal(crossCheckSql(spec), "");
  });

  test("batches stay under D1's compound-SELECT term limit", () => {
    // D1 rejected a compound SELECT past roughly five terms.
    assert.ok(FRESHNESS_BATCH <= 4, "batch size must keep a margin under 5");
  });

  test("only tables with a column are swept", () => {
    const swept = freshnessTables();
    assert.ok(!swept.includes("api_key_blocks"), "no timestamp column");
    assert.ok(swept.includes("neurons"));
  });
});

describe("stampDivergences", () => {
  const spec: Record<string, FreshnessExpectation> = {
    big: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: HOUR,
      reason: "x",
      stampFrom: "big_passes",
    },
    plain: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "y" },
  };

  test("agreement is silence", () => {
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: 1000, actual: 1000 }], spec),
      [],
    );
  });

  test("a disagreement carries BOTH numbers, not a boolean", () => {
    // Whoever reads the alarm needs to know which way it drifted and by how
    // much -- "they disagree" is not actionable on its own.
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: 2000, actual: 1000 }], spec),
      [{ table: "big", stampFrom: "big_passes", cheap: 2000, actual: 1000 }],
    );
  });

  test("the LAG direction is expected, not a divergence (#10656)", () => {
    // The pass row lands after the rows it counts, so a cheap stamp that
    // trails is the writes being ordered. Demanding equality made that
    // indistinguishable from a fault and pinned the lane at `unknown` --
    // measured at 75 minutes on 2026-08-11. `confirmRedirectedStale` is what
    // stops the lag costing a false alarm instead.
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: 1000, actual: 2000 }], spec),
      [],
    );
  });

  test("a cheap stamp RUNNING AHEAD is still reported -- that is #9530", () => {
    // The genuinely alarming direction: the pass row claims data the table
    // does not hold, which is a freshness signal advancing over data that has
    // not arrived.
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: 2000, actual: 1999 }], spec),
      [{ table: "big", stampFrom: "big_passes", cheap: 2000, actual: 1999 }],
    );
  });

  test("an empty pass table beside a populated one IS a divergence", () => {
    // This is the redirect reading nothing at all -- the failure the
    // cross-check exists for. Skipping nulls would make it look healthy.
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: null, actual: 1000 }], spec),
      [{ table: "big", stampFrom: "big_passes", cheap: null, actual: 1000 }],
    );
  });

  test("both empty is a table nothing has written yet, not a divergence", () => {
    assert.deepEqual(
      stampDivergences([{ t: "big", cheap: null, actual: null }], spec),
      [],
    );
  });

  test("a row for a table with no stampFrom is ignored", () => {
    assert.deepEqual(
      stampDivergences([{ t: "plain", cheap: 1, actual: 2 }], spec),
      [],
    );
  });

  test("a row with no table name is ignored rather than crashed on", () => {
    // A store that answers without the label column must not take the sweep
    // down with it -- the freshness result beside it is still real.
    assert.deepEqual(stampDivergences([{ cheap: 1, actual: 2 }], spec), []);
  });
});

describe("crossCheckStamps", () => {
  const redirected: Record<string, FreshnessExpectation> = {
    big: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: HOUR,
      reason: "x",
      stampFrom: "big_passes",
    },
  };
  const plainOnly: Record<string, FreshnessExpectation> = {
    plain: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "y" },
  };

  test("a spec with no redirects asks nothing and reports no failure", async () => {
    // Nothing to prove is not the same as failing to prove it.
    assert.deepEqual(await crossCheckStamps(null, {}, plainOnly), {
      divergences: [],
      failed: false,
    });
  });

  test("no reachable store is a FAILURE, not a silent pass", async () => {
    // readStore(null, ...) yields no db. The redirect went unverified this
    // tick, which the sweep must escalate rather than absorb.
    assert.deepEqual(await crossCheckStamps(null, {}, redirected), {
      divergences: [],
      failed: true,
    });
  });

  test("zero cross-check rows is agreement, not a crash", async () => {
    // The D1 "no results key" case retired with the envelope (#10909): the
    // owned query() answers rows, so zero rows IS the agreement shape.
    const db = { query: async () => [] };
    assert.deepEqual(
      await crossCheckStamps(null, { db: db as never }, redirected),
      { divergences: [], failed: false },
    );
  });

  test("rows that disagree come back as divergences", async () => {
    const db = { query: async () => [{ t: "big", cheap: 2, actual: 1 }] };
    const out = await crossCheckStamps(null, { db: db as never }, redirected);
    assert.equal(out.failed, false);
    assert.deepEqual(out.divergences, [
      { table: "big", stampFrom: "big_passes", cheap: 2, actual: 1 },
    ]);
  });

  test("a throwing store is a failure, not an exception", async () => {
    const db = {
      query: async (): Promise<never> => {
        throw new Error("store: overloaded");
      },
    };
    assert.deepEqual(
      await crossCheckStamps(null, { db: db as never }, redirected),
      { divergences: [], failed: true },
    );
  });
});

describe("confirmRedirectedStale (#10656)", () => {
  const NOW = 10 * HOUR;
  const spec: Record<string, FreshnessExpectation> = {
    big: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: HOUR,
      reason: "x",
      stampFrom: "big_passes",
    },
    plain: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "y" },
  };
  const staleBig = {
    table: "big",
    ageMs: 2 * HOUR,
    maxAgeMs: HOUR,
    reason: "x",
  };
  const stalePlain = {
    table: "plain",
    ageMs: 2 * HOUR,
    maxAgeMs: HOUR,
    reason: "y",
  };

  /** Answers the confirm's own `{t, mx}` shape. */
  function confirmDb(byTable: Record<string, number | null>, fail = false) {
    return {
      async query(sql: string) {
        if (fail) throw new Error("store: overloaded");
        const names = [...sql.matchAll(/SELECT '(\w+)' AS t/g)].map(
          (m) => m[1],
        );
        return names.map((t) => ({ t, mx: byTable[t as string] ?? null }));
      },
    };
  }

  test("a redirected table whose OWN stamp is fresh is dropped", async () => {
    // The whole point: the pass table trails the data table, so a cheap stamp
    // can read late while the table itself is current. Measured at 75 minutes
    // against a 120-minute bound on 2026-08-11.
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      { db: confirmDb({ big: NOW - HOUR / 2 }) as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, []);
  });

  test("a redirected table that is REALLY stale still reports", async () => {
    // The confirm must not become a way to lose a real outage on the estate's
    // largest tables.
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      { db: confirmDb({ big: NOW - 5 * HOUR }) as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [staleBig]);
  });

  test("a NON-redirected table is never re-asked", async () => {
    // It measured itself; re-asking would be the scan this exists to avoid.
    let asked = 0;
    const db = {
      async query(sql: string) {
        asked += 1;
        return {
          async all() {
            return {
              results: [...sql.matchAll(/SELECT '(\w+)' AS t/g)].map((m) => ({
                t: m[1],
                mx: NOW,
              })),
            };
          },
        };
      },
    };
    const out = await confirmRedirectedStale(
      [stalePlain],
      null,
      { db: db as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [stalePlain]);
    assert.equal(asked, 0, "no confirm query for a table that measured itself");
  });

  test("a FAILED confirm keeps the stale finding", async () => {
    // Nothing refuted the cheap stamp, so dropping it here would be the one
    // way this could hide a real outage.
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      { db: confirmDb({}, true) as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [staleBig]);
  });

  test("no reachable store keeps the finding, resolving its own db", async () => {
    // No injected db and no env: readStore has nothing to open, so the
    // confirm asks nothing and cannot refute the cheap stamp. Same rule as a
    // failed query -- an unproven staleness is still reported.
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      {},
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [staleBig]);
  });

  test("a table with no stamp of its own keeps the finding", async () => {
    // An absence establishes nothing either way.
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      { db: confirmDb({ big: null }) as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [staleBig]);
  });

  test("a mixed list keeps the direct finding while clearing the confirmed one", async () => {
    // The filter runs over the WHOLE list, not just the suspects: a
    // non-redirected table measured itself and must survive a confirm that
    // clears its neighbour.
    const out = await confirmRedirectedStale(
      [staleBig, stalePlain],
      null,
      { db: confirmDb({ big: NOW - HOUR / 2 }) as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [stalePlain]);
  });

  test("a result carrying no rows key keeps the finding", async () => {
    // `result.results ?? []` -- a store that answers with no `results` key at
    // all is not a refutation, and must not be read as an empty confirm that
    // clears the finding.
    const db = {
      prepare() {
        return {
          async all() {
            return {};
          },
        };
      },
    };
    const out = await confirmRedirectedStale(
      [staleBig],
      null,
      { db: db as never },
      () => NOW,
      spec,
    );
    assert.deepEqual(out, [staleBig]);
  });

  test("nothing stale asks nothing at all", async () => {
    let asked = 0;
    const db = {
      prepare() {
        asked += 1;
        return {
          async all() {
            return { results: [] };
          },
        };
      },
    };
    assert.deepEqual(
      await confirmRedirectedStale(
        [],
        null,
        { db: db as never },
        () => NOW,
        spec,
      ),
      [],
    );
    assert.equal(asked, 0);
  });
});

describe("staleTables", () => {
  const spec: Record<string, FreshnessExpectation> = {
    fast: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: HOUR,
      reason: "hourly",
    },
    slow: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: 48 * HOUR,
      reason: "daily",
    },
    never: {
      column: "created_at",
      kind: "ms",
      maxAgeMs: null,
      reason: "signup",
    },
  };

  test("reports only tables past their OWN threshold, worst first", () => {
    const out = staleTables(
      new Map([
        ["fast", NOW - 5 * HOUR],
        ["slow", NOW - 5 * HOUR],
        ["never", NOW - 900 * HOUR],
      ]),
      NOW,
      spec,
    );
    assert.deepEqual(
      out.map((s) => s.table),
      ["fast"],
    );
    assert.equal(out[0].maxAgeMs, HOUR);
  });

  test("a null threshold is never stale, however old", () => {
    assert.deepEqual(staleTables(new Map([["never", 0]]), NOW, spec), []);
  });

  test("an EMPTY table is not stale", () => {
    // No arrival means nothing is late. Reporting it would make every
    // not-yet-populated table permanently loud.
    assert.deepEqual(staleTables(new Map(), NOW, spec), []);
  });

  test("exactly at the threshold is not stale", () => {
    assert.deepEqual(
      staleTables(new Map([["fast", NOW - HOUR]]), NOW, spec),
      [],
    );
  });
});

describe("parseFreshnessRows", () => {
  const spec: Record<string, FreshnessExpectation> = {
    ms: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "x" },
    dated: { column: "day", kind: "date", maxAgeMs: HOUR, reason: "x" },
  };

  test("reads epoch-ms and date columns alike", () => {
    const out = parseFreshnessRows(
      [
        { t: "ms", mx: NOW },
        { t: "dated", mx: "2026-08-07" },
      ],
      spec,
    );
    assert.equal(out.get("ms"), NOW);
    assert.equal(out.get("dated"), Date.parse("2026-08-07T00:00:00Z"));
  });

  test("an epoch stamp cast to text reads the same as the number", () => {
    // freshnessSql casts every MAX() to text so PostgreSQL accepts a UNION of
    // bigint and text stamps; the parse must read the text form back exactly.
    const out = parseFreshnessRows([{ t: "ms", mx: String(NOW) }], spec);
    assert.equal(out.get("ms"), NOW);
  });

  test("a NULL max is dropped, not read as 1970", () => {
    // `Number(null)` is 0 and passes Number.isFinite. Reading MAX() over an
    // empty table as epoch 0 would report it as decades stale.
    assert.equal(parseFreshnessRows([{ t: "ms", mx: null }], spec).size, 0);
    assert.equal(parseFreshnessRows([{ t: null, mx: NOW }], spec).size, 0);
    assert.equal(parseFreshnessRows([{ t: "ms", mx: "nope" }], spec).size, 0);
  });

  test("a table the spec does not know is ignored", () => {
    assert.equal(
      parseFreshnessRows([{ t: "surprise", mx: NOW }], spec).size,
      0,
    );
  });
});

describe("describeStaleTables", () => {
  test("names the age, the cap, and any known issue", () => {
    assert.equal(
      describeStaleTables([]),
      "every table is within its expected age",
    );
    assert.equal(
      describeStaleTables([
        {
          table: "surfaces",
          ageMs: 126 * HOUR,
          maxAgeMs: 48 * HOUR,
          reason: "x",
          knownIssue: "#9779",
        },
        { table: "neurons", ageMs: 3 * HOUR, maxAgeMs: 2 * HOUR, reason: "y" },
      ]),
      "surfaces 126.0h > 48h (known: #9779); neurons 3.0h > 2h",
    );
  });
});

describe("runTableFreshnessWatchdog", () => {
  const spec: Record<string, FreshnessExpectation> = {
    a: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "hourly" },
    b: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "hourly" },
    c: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "hourly" },
    d: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "hourly" },
    e: { column: "captured_at", kind: "ms", maxAgeMs: HOUR, reason: "hourly" },
    skip: { column: "", kind: "ms", maxAgeMs: null, reason: "no column" },
  };
  const fresh = { a: NOW, b: NOW, c: NOW, d: NOW, e: NOW };

  // --- the stampFrom cross-check ----------------------------------------
  //
  // The redirect is only sound while the pass stamp equals the table's own, so
  // these cover the three outcomes of proving it: agree, disagree, unaskable.
  const redirectSpec: Record<string, FreshnessExpectation> = {
    big: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: 8 * HOUR,
      reason: "redirected",
      stampFrom: "big_passes",
    },
    big_passes: {
      column: "captured_at",
      kind: "ms",
      maxAgeMs: 8 * HOUR,
      reason: "the pass table itself",
    },
  };

  test("agreement leaves the verdict alone", async () => {
    const spy = fakeDb({ big: NOW, big_passes: NOW }, [], {
      big: { cheap: NOW, actual: NOW },
    });
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec: redirectSpec,
    });
    assert.deepEqual(out.divergences, []);
    assert.equal(spy.written[0].verdict, "ok");
    assert.ok(!String(spy.written[0].detail).includes("stampFrom"));
  });

  test("a divergence is UNKNOWN, not stale, and names both numbers", async () => {
    // The data may be perfectly fresh -- what failed is the measurement. Saying
    // "stale" would report an outage that may not exist.
    const spy = fakeDb({ big: NOW, big_passes: NOW }, [], {
      big: { cheap: NOW, actual: NOW - 5 * HOUR },
    });
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec: redirectSpec,
    });
    assert.equal(out.divergences?.length, 1);
    assert.equal(spy.written[0].verdict, "unknown");
    const detail = String(spy.written[0].detail);
    assert.ok(detail.includes("stampFrom DIVERGED"), detail);
    assert.ok(detail.includes(String(NOW)), detail);
    assert.ok(detail.includes(String(NOW - 5 * HOUR)), detail);
  });

  test("an unaskable cross-check is UNKNOWN and says so distinctly", async () => {
    // "they disagree" and "we could not ask" are different findings, and the
    // detail has to tell them apart or the alarm points nowhere.
    const spy = fakeDb({ big: NOW, big_passes: NOW }, ["AS cheap"]);
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec: redirectSpec,
    });
    assert.deepEqual(out.divergences, []);
    assert.equal(spy.written[0].verdict, "unknown");
    const detail = String(spy.written[0].detail);
    assert.ok(detail.includes("cross-check unreadable"), detail);
    assert.ok(!detail.includes("DIVERGED"), detail);
  });

  test("a spec with no redirects never issues a cross-check", async () => {
    const spy = fakeDb(fresh);
    await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.ok(
      !spy.calls.some((c) => c.includes("AS cheap")),
      "nothing to cross-check, so nothing should be asked",
    );
  });

  test("records OK when every table is within its age", async () => {
    const spy = fakeDb(fresh);
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.deepEqual(out.stale, []);
    assert.equal(out.checked, 5);
    assert.equal(spy.written[0].lane, TABLE_FRESHNESS_LANE);
    assert.equal(spy.written[0].verdict, "ok");
  });

  test("batches rather than issuing one huge compound SELECT", async () => {
    const spy = fakeDb(fresh);
    await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    const selects = spy.calls.filter((c) => c.startsWith("SELECT"));
    assert.equal(selects.length, 2, "5 tables at batch size 4 = 2 batches");
    for (const s of selects) {
      assert.ok(
        (s.match(/UNION ALL/g) ?? []).length < 4,
        `batch has too many terms: ${s}`,
      );
    }
    // The column-less table is never queried.
    assert.ok(!selects.some((s) => s.includes("'skip'")));
  });

  test("records STALE with the worst age", async () => {
    const spy = fakeDb({ ...fresh, a: NOW - 9 * HOUR, b: NOW - 3 * HOUR });
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.deepEqual(
      out.stale?.map((s) => s.table),
      ["a", "b"],
    );
    assert.equal(spy.written[0].verdict, "stale");
    assert.equal(spy.written[0].age, 9 * HOUR);
  });

  test("ONE bad table costs ONLY itself, not the three beside it (#9866)", async () => {
    // a/b/c/d share a batch (FRESHNESS_BATCH = 4) and the stub fails any SQL
    // naming 'a'. The batch UNION therefore throws -- and used to take b, c
    // and d down with it, which is how 12 bad entries blinded 7 of 12 batches
    // and 58% of the estate. The retry reads them individually.
    const spy = fakeDb({ ...fresh, e: NOW - 9 * HOUR }, ["'a'"]);
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.equal(
      out.checked,
      4,
      "b, c and d must survive their batch-mate; e comes from its own batch",
    );
    assert.deepEqual(
      out.stale?.map((s) => s.table),
      ["e"],
    );
    // Names the table, not a batch count -- "7 of 12 batches unreadable" gave
    // nobody anything to go and fix.
    assert.match(String(spy.written[0].detail), /1 unreadable: a/);
  });

  test("a native deployment reads the tables it owns and names the rest", async () => {
    // One store, owning b..e. A request naming `a` as well is refused whole by
    // readStore, which used to leave the census with nothing read at all.
    const spy = fakeDb({ ...fresh, e: NOW });
    const out = await runTableFreshnessWatchdog(
      {
        NATIVE_READ_STORE: {
          tables: ["b", "c", "d", "e"],
          store: { ...spy.db, first: async () => null },
        },
      },
      { laneHealthDb: spy.db, now: () => NOW, spec },
    );
    assert.equal(out.checked, 4, "the four owned tables are read");
    assert.match(String(spy.written[0].detail), /1 unreadable: a/);
    assert.equal(spy.written[0].verdict, "unknown");
  });

  test("a table the market store owns is read from it, never from the app store's batch", async () => {
    // The TAO/USD index's readers read the typed series (migration 0079).
    // The app store owns `e` too, and answers it stale: the market store's
    // fresh answer is the one the verdict takes.
    const app = fakeDb({ ...fresh, e: NOW - 9 * HOUR });
    const market = fakeDb({ e: NOW });
    const out = await runTableFreshnessWatchdog(
      {
        NATIVE_READ_STORE: {
          tables: ["a", "b", "c", "d", "e"],
          store: { ...app.db, first: async () => null },
        },
        NATIVE_MARKET_READ_STORE: {
          tables: ["e"],
          store: { ...market.db, first: async () => null },
        },
      },
      { laneHealthDb: app.db, now: () => NOW, spec },
    );
    assert.equal(out.checked, 5);
    assert.deepEqual(out.stale ?? [], []);
    assert.ok(market.calls.some((sql) => sql.includes("'e'")));
    assert.ok(!app.calls.some((sql) => sql.includes("SELECT 'e' AS t")));
    // A table only the market store owns is read, not reported unreadable.
    const only = await runTableFreshnessWatchdog(
      {
        NATIVE_READ_STORE: {
          tables: ["a", "b", "c", "d"],
          store: { ...app.db, first: async () => null },
        },
        NATIVE_MARKET_READ_STORE: {
          tables: ["e"],
          store: { ...market.db, first: async () => null },
        },
      },
      { laneHealthDb: app.db, now: () => NOW, spec },
    );
    assert.equal(only.checked, 5);
    assert.equal(nativeMarketReadTables({}), null);
    assert.throws(
      () => nativeMarketReadTables({ NATIVE_MARKET_READ_STORE: {} }),
      /Selected native market read store is invalid/,
    );
  });

  test("a table the ops store owns is read from it, in a batch of its own", async () => {
    // The probe history's views (migration 0098): the ops store refuses a
    // batch naming a relation an ops table shadows, so its views are never
    // batched with the app's tables.
    const app = fakeDb({ ...fresh, d: NOW - 9 * HOUR });
    const ops = fakeDb({ d: NOW });
    const out = await runTableFreshnessWatchdog(
      {
        NATIVE_READ_STORE: {
          tables: ["a", "b", "c", "d", "e"],
          store: { ...app.db, first: async () => null },
        },
        NATIVE_OPS_READ_STORE: {
          tables: ["d"],
          beside: ["a", "b", "c", "e"],
          store: { ...ops.db, first: async () => null },
        },
      },
      { laneHealthDb: app.db, now: () => NOW, spec },
    );
    assert.equal(out.checked, 5);
    assert.deepEqual(out.stale ?? [], []);
    assert.ok(ops.calls.some((sql) => sql.includes("'d'")));
    assert.ok(!ops.calls.some((sql) => sql.includes("'a'")));
    assert.ok(!app.calls.some((sql) => sql.includes("SELECT 'd' AS t")));
    assert.equal(nativeOpsReadTables({}), null);
    assert.deepEqual(
      nativeOpsReadTables({ NATIVE_OPS_READ_STORE: { tables: ["d"] } }),
      ["d"],
    );
    for (const selected of [null, {}, { tables: [1] }])
      assert.throws(
        () => nativeOpsReadTables({ NATIVE_OPS_READ_STORE: selected }),
        /Selected native ops read store is invalid/,
      );
  });

  test("the native table set is null when unselected and refused when malformed", () => {
    assert.equal(nativeReadTables(null), null);
    assert.equal(nativeReadTables({}), null);
    assert.deepEqual(
      nativeReadTables({ NATIVE_READ_STORE: { tables: ["a", "b"] } }),
      ["a", "b"],
    );
    // A selected store that does not say what it owns is never read as
    // "owns nothing": that would report every table unreadable and hide the
    // misconfiguration behind an ordinary-looking verdict.
    for (const selected of [null, {}, { tables: "a" }, { tables: ["a", 1] }])
      assert.throws(
        () => nativeReadTables({ NATIVE_READ_STORE: selected }),
        /Selected native read store is invalid/,
      );
  });

  test("an unreadable table makes the verdict unknown, never ok (#9866)", async () => {
    // THE BUG: `failed` reached the detail STRING and never the verdict, so a
    // sweep that read 5 of 12 batches still published `ok` -- and lane-alarm
    // keys on the verdict, so nothing fired.
    const spy = fakeDb(fresh, ["'a'"]);
    await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.equal(
      spy.written[0].verdict,
      "unknown",
      "nothing measured is stale, but the sweep did not establish that every " +
        "table is fresh — `ok` is the one answer that cannot be right",
    );
    assert.match(String(spy.written[0].detail), /1 unreadable: a/);
  });

  test("a stale finding outranks an incomplete sweep", async () => {
    // A real breach is information; report it rather than downgrading to
    // unknown because some other table could not be read.
    const spy = fakeDb({ ...fresh, e: NOW - 9 * HOUR }, ["'a'"]);
    await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.equal(spy.written[0].verdict, "stale");
  });

  test("a complete sweep that measured NOTHING is not ok either", async () => {
    // D1 can answer without a `results` key; the `?? []` absorbs it rather
    // than throwing. Absorbing the crash must not also manufacture a green.
    const empty = fakeDb({});
    await runTableFreshnessWatchdog(null, {
      db: empty.db,
      laneHealthDb: empty.db,
      now: () => NOW,
      spec,
    });
    assert.equal(empty.written[0].verdict, "unknown");
  });

  test("EVERY batch failing is unknown, never ok", async () => {
    // "nothing was measured" and "nothing is stale" must not look alike.
    const spy = fakeDb(fresh, ["SELECT"]);
    const out = await runTableFreshnessWatchdog(null, {
      db: spy.db,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.equal(out.reason, "all batches failed");
    assert.equal(spy.written[0].verdict, "unknown");
  });

  test("an unbound D1 is unknown too", async () => {
    const spy = fakeDb({});
    const out = await runTableFreshnessWatchdog(null, {
      db: null,
      laneHealthDb: spy.db,
      now: () => NOW,
      spec,
    });
    assert.equal(out.reason, "all batches failed");
    assert.equal(spy.written[0].verdict, "unknown");
  });

  test("a batch answering zero rows contributes nothing, not a crash", async () => {
    // The D1 "no results key" premise retired with the envelope (#10909):
    // zero rows is the one nothing-shape the owned store can produce.
    const noKey = {
      query: async () => [],
      insert: async () => [],
    };
    const out = await runTableFreshnessWatchdog(null, {
      db: noKey,
      laneHealthDb: noKey,
      now: () => NOW,
      spec,
    });
    assert.equal(out.checked, 0);
    assert.deepEqual(out.stale, []);
  });

  test("takes its D1 and clock off env with no deps", async () => {
    const spy = fakeDb({});
    const out = await runTableFreshnessWatchdog({
      METAGRAPH_HEALTH_DB: spy.db,
    });
    assert.equal(out.attempted, true);
  });
});

// THE NATIVE STORE HOLDS NONE OF `neurons`, `neuron_daily`,
// `account_position_daily` OR `api_keys` UNDER THOSE NAMES. The first three are
// document pairs (migrations/postgres/0024) and the last moved to
// `account_api_keys` (0066), so the sweep named four relations the store
// refuses, and the cross-check -- which names the same three -- failed whole.
// The lane read `unknown` on every tick from the native cutover on. These run
// the real migrations against the real ownership list.
describe("a native store's own relations", () => {
  const MIN = 60 * 1000;
  const spec = Object.fromEntries(
    [
      "neurons",
      "neurons_passes",
      "neuron_daily",
      "account_position_daily",
      "api_keys",
    ].map((table) => [table, TABLE_FRESHNESS[table]!]),
  );

  async function nativeStore() {
    const db = new PGlite();
    await db.exec(
      "CREATE SCHEMA app; CREATE TABLE app.rpc_accounts (id bigint PRIMARY KEY);",
    );
    await db.exec(
      readFileSync("migrations/postgres/0024_neuron_documents.sql", "utf8"),
    );
    await db.exec(
      readFileSync("migrations/postgres/0066_account_api_keys.sql", "utf8"),
    );
    await db.exec("SET search_path TO app");
    const at = NOW - HOUR;
    // One pass at `at`: its receipt, and a non-empty document per family.
    await db.query("INSERT INTO neurons_passes VALUES ($1, 1, 1, $1)", [at]);
    await db.query(
      "INSERT INTO neurons_documents VALUES (1, '', 0, $1, '\\x00')",
      [at],
    );
    await db.query("INSERT INTO neurons_members VALUES (1, 0, 'h', 'c', 0)");
    for (const family of ["neuron_daily", "account_position_daily"]) {
      await db.query(
        `INSERT INTO ${family}_documents VALUES (1, '2026-08-04', 0, $1, '\\x00')`,
        [at],
      );
    }
    await db.query(
      "INSERT INTO neuron_daily_members (netuid, uid, snapshot_date, shard) VALUES (1, 0, '2026-08-04', 0)",
    );
    await db.query(
      "INSERT INTO account_position_daily_members VALUES ('5a', 1, '2026-08-04', 0)",
    );
    // NEWER stamps that are not the family's: a document whose members were
    // all pruned, and (for `neurons`) a dated document outside the current
    // snapshot. Either one read as the stamp would hide a stale family.
    await db.query(
      "INSERT INTO neurons_documents VALUES (2, '', 0, $1, '\\x00'), (1, '2026-08-05', 0, $1, '\\x00')",
      [NOW],
    );
    for (const family of ["neuron_daily", "account_position_daily"]) {
      await db.query(
        `INSERT INTO ${family}_documents VALUES (1, '2026-08-05', 0, $1, '\\x00')`,
        [NOW],
      );
    }
    await db.query("INSERT INTO rpc_accounts VALUES (1)");
    await db.query(
      "INSERT INTO account_api_keys (prefix, secret_sha256, account_id, scopes, created_at) " +
        "VALUES ('0123456789abcdef', decode(repeat('00', 32), 'hex'), 1, ARRAY['read'], to_timestamp($1::double precision / 1000))",
      [NOW - 2 * HOUR],
    );
    const store = {
      query: async (sql: string, values?: unknown[]) =>
        (await db.query(sql, values)).rows as Record<string, unknown>[],
      first: async () => null,
    };
    const env = {
      NATIVE_READ_STORE: { tables: NATIVE_SOURCE_RELATIONS.app, store },
    };
    return { db, store, env };
  }

  test("each document family's own stamp is its greatest non-empty document's", async () => {
    const { db, store } = await nativeStore();
    try {
      for (const table of [
        "neurons",
        "neuron_daily",
        "account_position_daily",
      ]) {
        const [row] = await store.query(
          `SELECT (${actualStampSql(table, spec[table]!, true)}) AS mx`,
        );
        assert.equal(
          Number(row!.mx),
          NOW - HOUR,
          `${table}: the pruned or dated document's newer stamp is not the family's`,
        );
      }
      // Off a native store, every entry still reads its own name.
      assert.equal(
        actualStampSql("neurons", spec.neurons!),
        "SELECT MAX(captured_at) FROM neurons",
      );
    } finally {
      await db.close();
    }
  });

  test("the sweep reads every entry, and the cross-check proves the redirect", async () => {
    const { db, env } = await nativeStore();
    try {
      const spy = fakeDb({});
      const out = await runTableFreshnessWatchdog(env, {
        laneHealthDb: spy.db,
        now: () => NOW,
        spec,
      });
      const written = spy.written.at(-1)!;
      assert.equal(written.verdict, "ok", String(written.detail));
      assert.doesNotMatch(String(written.detail), /unreadable/);
      assert.equal(out.checked, 5, "all five entries answered");
      assert.deepEqual(out.divergences, []);
    } finally {
      await db.close();
    }
  });

  test("a pass receipt that runs ahead of its documents still diverges on a native store", async () => {
    const { db, env } = await nativeStore();
    try {
      await db.query("INSERT INTO neurons_passes VALUES ($1, 1, 1, $1)", [
        NOW - MIN,
      ]);
      const spy = fakeDb({});
      const out = await runTableFreshnessWatchdog(env, {
        laneHealthDb: spy.db,
        now: () => NOW,
        spec,
      });
      assert.deepEqual((out.divergences ?? []).map((d) => d.table).sort(), [
        "account_position_daily",
        "neuron_daily",
        "neurons",
      ]);
      assert.equal(spy.written.at(-1)!.verdict, "unknown");
    } finally {
      await db.close();
    }
  });
});

describe("the deployed wiring", () => {
  test("the cron the handler dispatches on is declared", async () => {
    const { TABLE_FRESHNESS_CRON } = await import("../workers/config.ts");
    const { scheduledCrons } = await import("./helpers/native-schedule.ts");
    assert.ok(
      scheduledCrons("data").includes(TABLE_FRESHNESS_CRON),
      `the native schedule declares no "${TABLE_FRESHNESS_CRON}" cron, so the sweep never runs`,
    );
  });

  test("the cadence is faster than the tightest threshold it enforces", async () => {
    // A sweep slower than what it checks would report a breach late enough to
    // be useless. Hourly against a two-hour floor leaves one tick of margin.
    const { TABLE_FRESHNESS_CRON } = await import("../workers/config.ts");
    assert.match(
      TABLE_FRESHNESS_CRON,
      /^\d+ \* \* \* \*$/,
      "expected an hourly cron",
    );
    const tightest = Math.min(
      ...Object.values(TABLE_FRESHNESS)
        .map((e) => e.maxAgeMs)
        .filter((v): v is number => v != null),
    );
    assert.ok(
      tightest >= 2 * HOUR,
      `tightest threshold is ${tightest / HOUR}h but the sweep runs hourly -- ` +
        `anything under 2h would alarm on its own sampling gap`,
    );
  });
});
