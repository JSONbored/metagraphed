import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";
import {
  buildSubnetPriceShareComposition as build,
  loadSubnetPriceShareComposition as load,
  PRICE_SHARE_COMPOSITION_SQL,
} from "../src/subnet-price-share-composition.ts";
import {
  PRICE_SHARE_COMPOSITION_DAYS,
  PRICE_SHARE_COMPOSITION_ROWS,
} from "../src/route-limits.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { SubnetPriceShareCompositionArtifactSchema } from "../schemas-src/routes/subnet-price-share-composition.ts";
import { API_ROUTES, buildOpenApiExampleRegistry } from "../src/contracts.ts";

const nowMs = Date.UTC(2026, 9, 18, 12);
const options = { nowMs };
type Row = Record<string, unknown>;
const row = (
  netuid = 0,
  emission_share: unknown = 1,
  snapshot_date = "2026-10-17",
  captured_at: unknown = nowMs - 86_400_000,
): Row => ({ netuid, emission_share, snapshot_date, captured_at });
const day = (date: string, shares = [0.4, 0.2, 0.1, 0.1, 0.08, 0.07, 0.05]) =>
  shares.map((share, netuid) => row(netuid, share, date));

describe("estimated price-share composition", () => {
  it("publishes an honest unavailable worked example from the canonical builder", () => {
    const document = JSON.parse(
      readFileSync(
        new URL("../public/metagraph/openapi.json", import.meta.url),
        "utf8",
      ),
    ) as {
      components: {
        schemas: Record<string, Record<string, unknown>>;
        examples: Record<string, { value: { data: unknown } }>;
      };
    };
    const registry = buildOpenApiExampleRegistry(
      document.components.schemas,
      API_ROUTES.filter(
        (route) => route.id === "subnet-price-share-composition",
      ),
    );
    const example =
      document.components.examples.SubnetPriceShareCompositionArtifactResponse;
    expect(
      registry.examples.SubnetPriceShareCompositionArtifactResponse,
    ).toMatchObject({
      value: { data: build(null, options) },
    });
    expect(
      SubnetPriceShareCompositionArtifactSchema.parse(example.value.data),
    ).toEqual(build(null, options));
  });

  it("uses the current clock by default without synthesizing a current-day point", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
    try {
      expect(build([row()]).points).toHaveLength(1);
      expect(
        await load({
          async query<T>() {
            return [] as T[];
          },
        }),
      ).toEqual([]);
      expect(
        await load(
          {
            async query<T>() {
              return [] as T[];
            },
          },
          {},
        ),
      ).toEqual([]);
      expect(build([row()], {}).points).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });
  it("fixes a cohort from the newest date, keeps Root and emits exact residuals in chronological order", () => {
    const result = build(
      [
        ...day("2026-10-17"),
        ...day("2026-10-15", [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.4]),
      ],
      options,
    );
    expect(result.series.map((series) => series.netuid)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(result.points.map((point) => point.day)).toEqual([
      "2026-10-15",
      "2026-10-17",
    ]);
    expect(result.points[0].shares).toEqual([0.1, 0.1, 0.1, 0.1, 0.1, 0.1]);
    const residuals = result.points.map((point) => point.other_share);
    expect(residuals).toEqual([0.4, 0.05]);
    expect(result.oldest_day).toBe("2026-10-15");
    expect(result.newest_day).toBe("2026-10-17");
    expect(SubnetPriceShareCompositionArtifactSchema.parse(result)).toEqual(
      result,
    );
  });

  it("breaks share ties by netuid and never reorders the cohort on older dates", () => {
    const latest = [6, 5, 4, 3, 2, 1, 0].map((netuid) =>
      row(netuid, netuid === 6 ? 0.4 : 0.1),
    );
    const result = build(latest, options);
    expect(result.series.map((series) => series.netuid)).toEqual([
      6, 0, 1, 2, 3, 4,
    ]);
    expect(result.points[0].other_share).toBe(0.1);
  });

  it("does not replace missing selected observations with zeroes or unpriced rows", () => {
    const older = day("2026-10-16").filter((entry) => entry.netuid !== 1);
    older.push(row(7, 0.2, "2026-10-16"), row(1, null, "2026-10-16"));
    const result = build([...day("2026-10-17"), ...older], options);
    expect(result.points).toHaveLength(1);
    const unpriced = row(42, null);
    unpriced.captured_at = null;
    expect(build([row(), unpriced], options).points[0].shares).toEqual([1]);
  });

  it("accepts legitimate source rounding on either side of one without re-normalizing", () => {
    const shares = [
      0.142857, 0.142857, 0.142857, 0.142857, 0.142857, 0.142857, 0.142857,
    ];
    const result = build(day("2026-10-17", shares), options);
    expect(result.points[0].shares).toEqual(shares.slice(0, 6));
    expect(result.points[0].other_share).toBe(0.142858);
    const high = build(
      day("2026-10-17", [0.142858, 0.142858, ...shares.slice(2)]),
      options,
    );
    expect(high.points).toHaveLength(1);
  });

  it("keeps the newest eligible cohort while omitting its over-unit point", () => {
    const latest = [0.333333, 0.333333, 0.333335].map((share, index) =>
      row(index + 8, share),
    );
    const older = [0.3, 0.3, 0.4].map((share, index) =>
      row(index + 8, share, "2026-10-16"),
    );
    const result = build([...latest, ...older], options);
    expect(result.series).toEqual([
      { netuid: 10 },
      { netuid: 8 },
      { netuid: 9 },
    ]);
    expect(result.points.map((point) => point.day)).toEqual(["2026-10-16"]);
    expect(result.points[0].shares).toEqual([0.4, 0.3, 0.3]);
    expect(build(latest, options)).toMatchObject({
      point_count: 0,
      points: [],
    });
  });

  it("keeps older points whose fixed cohort fits even if a different local top six exceeds one", () => {
    const latest = [1, 2, 3, 4, 5, 6].map((netuid) =>
      row(netuid, netuid === 1 ? 1 : 0),
    );
    const older = [1, 2, 3, 4, 5, 6, 7].map((netuid) =>
      row(
        netuid,
        netuid === 1 ? 0.5 : netuid === 7 ? 0.500001 : 0,
        "2026-10-16",
      ),
    );
    const result = build([...latest, ...older], options);
    expect(result.points).toHaveLength(2);
    expect(result.points[0]).toMatchObject({
      shares: [0.5, 0, 0, 0, 0, 0],
      other_share: 0.5,
    });
  });

  it("omits an older selected total above one rather than clamping it", () => {
    const latest = day("2026-10-17", [0.4, 0.3, 0.3]);
    const old = day("2026-10-16", [0.4, 0.3, 0.300001]);
    expect(
      build([...latest, ...old], options).points.map((point) => point.day),
    ).toEqual(["2026-10-17"]);
  });

  it.each([
    undefined,
    "0.5",
    true,
    {},
    NaN,
    Infinity,
    -0.1,
    1.1,
    0.1234567,
    Number.MIN_VALUE,
    1e-20,
  ])("omits malformed/off-grid share %s", (value) => {
    const result = build([{ ...row(), emission_share: value }], options);
    expect(result.points).toEqual([]);
  });
  it.each([
    null,
    undefined,
    "123",
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    nowMs + 1,
  ])("omits uncaptured timestamp %s", (value) => {
    const result = build([{ ...row(), captured_at: value }], options);
    expect(result.points).toEqual([]);
  });
  it.each([undefined, null, "1", -1, 65536, 0.5, NaN, Infinity])(
    "omits invalid netuid %s",
    (value) => {
      expect(build([{ ...row(), netuid: value }], options).points).toEqual([]);
    },
  );
  it("omits duplicate netuids, mixed captures, empty numeric sets and partial normalization", () => {
    for (const rows of [
      [row(), row()],
      [row(0, 0.5), row(1, 0.5, "2026-10-17", nowMs - 1)],
      [row(0, null)],
      [row(0, 0.9)],
      [row(0, 0.5), row(1, 0.499998)],
    ])
      expect(build(rows, options).points).toEqual([]);
  });

  describe("a day the pool's block sample wrote (#13734)", () => {
    const blockAt = nowMs - 86_400_000 + 60_000;
    const sampled = (
      netuid: number,
      emission_share: unknown,
      block: number = 7_000_000,
      at: number = blockAt,
    ): Row => ({
      ...row(netuid, emission_share, "2026-10-17", nowMs - 86_400_000 + netuid),
      pool_pass: `${block}@${at}`,
    });
    // A field set after the helper, so an undefined value reaches the reader
    // rather than a default parameter.
    const withField = (field: string, value: unknown): Row => ({
      ...sampled(0, 1),
      [field]: value,
    });
    const third = 1 / 3;

    it("is one observed set: its block names the pass, and exact shares round to the micro-unit", () => {
      // The discriminating shape: a block share is off the snapshot's grid,
      // and the registry rows beneath it carry different capture times.
      expect(Math.round(third * 1_000_000) / 1_000_000).not.toBe(third);
      const result = build(
        [sampled(0, third), sampled(1, third), sampled(2, third)],
        options,
      );
      expect(result.points).toEqual([
        {
          day: "2026-10-17",
          captured_at: new Date(blockAt).toISOString(),
          shares: [0.333333, 0.333333, 0.333333],
          other_share: 0.000001,
        },
      ]);
    });

    it("refuses a day mixing two blocks, two observation times, or a block with the snapshot pass", () => {
      for (const rows of [
        [sampled(0, 0.5), sampled(1, 0.5, 7_000_001)],
        [sampled(0, 0.5, 7_000_000, blockAt - 5), sampled(1, 0.5)],
        [sampled(0, 0.5), row(1, 0.5)],
      ])
        expect(build(rows, options).points).toEqual([]);
    });

    it.each([
      "",
      "@",
      "7000000",
      "7000000@",
      `@${blockAt}`,
      `-1@${blockAt}`,
      `07000000@${blockAt}`,
      `0.5@${blockAt}`,
      `${Number.MAX_SAFE_INTEGER + 1}0@${blockAt}`,
      "7000000@0",
      `7000000@${nowMs + 1}`,
      `7000000@${blockAt}.5`,
      ` 7000000@${blockAt}`,
      7_000_000,
      true,
    ])("refuses pass %s", (value) => {
      expect(build([withField("pool_pass", value)], options).points).toEqual(
        [],
      );
    });
    it.each([undefined, null, "0.5", NaN, -0.1, 1.1])(
      "refuses share %s",
      (value) => {
        expect(
          build([withField("emission_share", value)], options).points,
        ).toEqual([]);
      },
    );
    it("reads block zero and the control row it is refused beside", () => {
      expect(
        build([withField("pool_pass", `0@${blockAt}`)], options).point_count,
      ).toBe(1);
      expect(build([sampled(0, 1)], options).point_count).toBe(1);
    });
    it("still refuses a block whose shares do not sum to one", () => {
      expect(build([sampled(0, 0.5), sampled(1, 0.4)], options).points).toEqual(
        [],
      );
    });
  });

  it.each([
    undefined,
    null,
    "",
    "2026-02-30",
    "2026-13-01",
    "0000-00-00",
    "2026-10-17T00:00:00Z",
    "2026-10-18",
    "2026-10-19",
    "2026-08-22",
  ])("omits malformed, open, future or out-of-window date %s", (value) => {
    const result = build([{ ...row(), snapshot_date: value }], options);
    expect(result.points).toEqual([]);
  });

  it("retains 56 closed UTC dates including the oldest boundary", () => {
    const rows = Array.from(
      { length: PRICE_SHARE_COMPOSITION_DAYS },
      (_, index) =>
        row(
          0,
          1,
          new Date(Date.UTC(2026, 9, 18) - (index + 1) * 86_400_000)
            .toISOString()
            .slice(0, 10),
        ),
    );
    expect(build(rows, options).points).toHaveLength(56);
    expect(build(rows, options).oldest_day).toBe("2026-08-23");
  });

  it("distinguishes unavailable reads from a successful empty window", () => {
    const unavailable = build(null, options);
    expect(unavailable).toMatchObject({
      point_count: null,
      degraded: { reason: "unavailable" },
      points: [],
      series: [],
    });
    const parsed = SubnetPriceShareCompositionArtifactSchema.parse(unavailable);
    expect(parsed).toEqual(unavailable);
    const empty = build([], options);
    expect(empty).toMatchObject({
      point_count: 0,
      oldest_day: null,
      newest_day: null,
      points: [],
      series: [],
    });
    expect(empty).not.toHaveProperty("degraded");
  });
});

describe("bounded snapshot query on PostgreSQL", () => {
  // The typed tables, their indexes and the app.subnet_snapshots view exactly
  // as the PostgreSQL migrations declare them.
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );
  const statement = (text: string, start: string) => {
    // Anchored at a line start, so a comment naming the statement is skipped.
    const at = text.search(new RegExp("^" + start.replaceAll(".", "\\."), "m"));
    if (at < 0) throw new Error(`migration has no ${start}`);
    return text.slice(at, text.indexOf(";\n", at) + 1);
  };
  const days = migration("0085_subnet_days.sql");
  const pools = migration("0080_market_pool_days.sql");
  const view = migration("0087_subnet_snapshots_view.sql");
  const ddl = [
    "CREATE SCHEMA app; CREATE SCHEMA state; CREATE SCHEMA market;",
    statement(days, "CREATE TABLE state.subnet_days"),
    statement(days, "CREATE TABLE app.subnet_registry_days"),
    statement(days, "CREATE INDEX subnet_registry_days_day"),
    statement(pools, "CREATE TABLE market.pool_days"),
    statement(pools, "CREATE INDEX pool_days_day"),
    statement(view, "CREATE VIEW app.subnet_snapshots"),
  ];
  // The query the view answered before: its ISO text date filters and orders.
  const VIEW_SQL =
    "SELECT netuid, snapshot_date, captured_at, emission_share" +
    " FROM app.subnet_snapshots WHERE snapshot_date >= ? AND snapshot_date < ?" +
    " ORDER BY snapshot_date DESC, netuid DESC LIMIT ?";
  const bindings = [
    "2026-08-23",
    "2026-10-18",
    "2026-08-23",
    "2026-10-18",
    PRICE_SHARE_COMPOSITION_ROWS + 1,
  ];

  async function fixture() {
    // BIGINT as the production driver parses it (src/pg-sql.ts).
    const pg = new PGlite({
      parsers: {
        20: (value: string) => {
          const n = Number(value);
          return Number.isSafeInteger(n) ? n : value;
        },
      },
    });
    for (const text of ddl) await pg.exec(text);
    const query = async <T>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> =>
      (await pg.query<T>(toPositionalPlaceholders(sql), values)).rows;
    return { pg, query };
  }

  /** A row's pass as pool_days' columns: block, sampled, observed time. */
  function poolPass(pass: unknown): [unknown, boolean, unknown] {
    if (typeof pass !== "string") return [null, false, null];
    const [block, at] = pass.split("@");
    return [
      block === "" ? null : Number(block),
      true,
      at === "" ? null : Number(at),
    ];
  }

  /** One registry day per row, and its pool reading where it has a share. */
  async function put(pg: PGlite, rows: Row[]) {
    for (const entry of rows) {
      await pg.query(
        "INSERT INTO app.subnet_registry_days(netuid,day,captured_at)" +
          " VALUES($1,$2::date,to_timestamp($3::double precision/1000))",
        [entry.netuid, entry.snapshot_date, entry.captured_at],
      );
      if (entry.emission_share !== null)
        await pg.query(
          "INSERT INTO market.pool_days(netuid,day,block_number,sampled,observed_at,emission_share)" +
            " VALUES($1,$2::date,$3,$4,COALESCE(to_timestamp($5::double precision/1000),now()),$6)",
          [
            entry.netuid,
            entry.snapshot_date,
            ...poolPass(entry.pool_pass),
            entry.emission_share,
          ],
        );
    }
  }

  interface PlanNode {
    "Node Type": string;
    "Index Name"?: string;
    "Index Cond"?: string;
    Plans?: PlanNode[];
  }
  const nodes = (node: PlanNode): PlanNode[] => [
    node,
    ...(node.Plans ?? []).flatMap(nodes),
  ];
  async function plan(pg: PGlite, sql: string, values: unknown[]) {
    await pg.exec("BEGIN; SET LOCAL enable_seqscan = off;");
    try {
      const [explained] = (
        await pg.query<{ "QUERY PLAN": unknown }>(
          "EXPLAIN (FORMAT JSON) " + toPositionalPlaceholders(sql),
          values,
        )
      ).rows;
      const value = explained!["QUERY PLAN"];
      const parsed = (
        typeof value === "string" ? JSON.parse(value) : value
      ) as { Plan: PlanNode }[];
      return parsed[0]!.Plan;
    } finally {
      await pg.exec("ROLLBACK");
    }
  }
  /** Every relation is reached through an index condition, and the date
   * bounds are the registry index's own condition. */
  const bounded = (root: PlanNode) => {
    const all = nodes(root);
    return (
      all.every((node) => node["Node Type"] !== "Seq Scan") &&
      all
        .filter((node) => /Index (Only )?Scan/.test(node["Node Type"]))
        .every((node) => node["Index Cond"] !== undefined) &&
      all.some(
        (node) =>
          node["Index Name"] === "subnet_registry_days_day" &&
          /day >= .*day < /.test(node["Index Cond"] ?? ""),
      )
    );
  };

  it("reaches the registry and pool day indexes with its date bounds; the view's text date cannot", async () => {
    const { pg, query } = await fixture();
    try {
      // A year of twenty subnets, so the planner weighs real statistics.
      await pg.query(
        "INSERT INTO app.subnet_registry_days(netuid,day,captured_at)" +
          " SELECT n, d::date, d + interval '1 hour'" +
          " FROM generate_series(0,19) n," +
          " generate_series(timestamptz '2025-10-01', timestamptz '2026-10-18', interval '1 day') d",
      );
      await pg.query(
        "INSERT INTO market.pool_days(netuid,day,sampled,observed_at,emission_share)" +
          " SELECT netuid, day, false, captured_at, 0.05 FROM app.subnet_registry_days",
      );
      await pg.exec("ANALYZE");
      const native = await plan(pg, PRICE_SHARE_COMPOSITION_SQL, bindings);
      expect(native["Node Type"]).toBe("Limit");
      expect(bounded(native), JSON.stringify(native)).toBe(true);
      // The guard refuses the query it replaced: through the view, the date
      // is text no index can range over.
      const legacy = await plan(pg, VIEW_SQL, [
        bindings[0],
        bindings[1],
        bindings[4],
      ]);
      expect(bounded(legacy), JSON.stringify(legacy)).toBe(false);

      let calls = 0;
      const result = await load(
        {
          async query<T>(sql: string, values?: unknown[]) {
            calls += 1;
            expect(sql).toBe(PRICE_SHARE_COMPOSITION_SQL);
            expect(values).toEqual(bindings);
            return query<T>(sql, values);
          },
        },
        options,
      );
      expect(calls).toBe(1);
      expect(result).toHaveLength(20 * 56);
      console.info(
        "#11550 PostgreSQL query plan",
        JSON.stringify({ bindings, native }),
      );
    } finally {
      await pg.close();
    }
  });

  it("answers exactly the rows the view answers", async () => {
    const { pg, query } = await fixture();
    try {
      await put(pg, [
        row(0),
        row(1, null),
        row(2, 0.25, "2026-10-16", nowMs - 2 * 86_400_000 + 123),
        row(0, 1, "2026-10-18"),
        row(0, 1, "2026-08-22"),
        row(3, 0.5, "2026-08-23"),
      ]);
      // A pool reading on a day the registry never measured is no row.
      await pg.query(
        "INSERT INTO market.pool_days(netuid,day,sampled,observed_at,emission_share)" +
          " VALUES(9,'2026-10-17',false,now(),0.9)",
      );
      const loaded = await load({ query }, options);
      // The view's four columns, row for row; the pool pass columns beside
      // them are the reader's own (#13734).
      const rows = loaded!.map(
        ({ netuid, snapshot_date, captured_at, emission_share }) => ({
          netuid,
          snapshot_date,
          captured_at,
          emission_share,
        }),
      );
      expect(loaded!.map(({ pool_pass }) => pool_pass)).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(rows).toEqual(
        await query(VIEW_SQL, [bindings[0], bindings[1], bindings[4]]),
      );
      expect(rows).toEqual([
        {
          netuid: 1,
          snapshot_date: "2026-10-17",
          captured_at: nowMs - 86_400_000,
          emission_share: null,
        },
        {
          netuid: 0,
          snapshot_date: "2026-10-17",
          captured_at: nowMs - 86_400_000,
          emission_share: 1,
        },
        {
          netuid: 2,
          snapshot_date: "2026-10-16",
          captured_at: nowMs - 2 * 86_400_000 + 123,
          emission_share: 0.25,
        },
        {
          netuid: 3,
          snapshot_date: "2026-08-23",
          captured_at: nowMs - 86_400_000,
          emission_share: 0.5,
        },
      ]);
    } finally {
      await pg.close();
    }
  });

  it("serves a day the block sample wrote, whose registry captures differ (#13734)", async () => {
    const { pg, query } = await fixture();
    try {
      const blockAt = nowMs - 86_400_000 + 60_000;
      await put(
        pg,
        [0, 1, 2].map((netuid) => ({
          ...row(netuid, 1 / 3, "2026-10-17", nowMs - 86_400_000 + netuid),
          pool_pass: `7000000@${blockAt}`,
        })),
      );
      const rows = await load({ query }, options);
      expect(rows!.map((entry) => entry.pool_pass)).toEqual([
        `7000000@${blockAt}`,
        `7000000@${blockAt}`,
        `7000000@${blockAt}`,
      ]);
      const result = build(rows, options);
      expect(result.point_count).toBe(1);
      expect(result.points[0]).toMatchObject({
        day: "2026-10-17",
        captured_at: new Date(blockAt).toISOString(),
        shares: [0.333333, 0.333333, 0.333333],
      });
      // A sampled row the writer left without its block still names a
      // sampled pass, one the reader refuses, never the snapshot's.
      await pg.query(
        "UPDATE market.pool_days SET block_number = NULL WHERE netuid = 1",
      );
      const unblocked = await load({ query }, options);
      expect(unblocked!.map((entry) => entry.pool_pass)).toEqual([
        `7000000@${blockAt}`,
        `@${blockAt}`,
        `7000000@${blockAt}`,
      ]);
      expect(build(unblocked, options).points).toEqual([]);
    } finally {
      await pg.close();
    }
  });

  it("limits raw rows plus one sentinel and omits a partly read boundary date", async () => {
    const { pg, query } = await fixture();
    try {
      const insertedRows = PRICE_SHARE_COMPOSITION_ROWS + 2;
      await pg.query(
        "INSERT INTO app.subnet_registry_days(netuid,day,captured_at)" +
          " SELECT i, '2026-10-17', to_timestamp(($1::bigint - 1000)/1000.0)" +
          " FROM generate_series(0, $2::int - 1) i",
        [nowMs, insertedRows],
      );
      await pg.query(
        "INSERT INTO market.pool_days(netuid,day,sampled,observed_at,emission_share)" +
          " SELECT i, '2026-10-17', false, now(), CASE WHEN i = $1::int THEN 1 ELSE 0 END" +
          " FROM generate_series(0, $2::int - 1) i",
        [PRICE_SHARE_COMPOSITION_ROWS + 1, insertedRows],
      );
      const rows = await load({ query }, options);
      expect(rows).toHaveLength(PRICE_SHARE_COMPOSITION_ROWS + 1);
      const serializedRows = JSON.stringify(rows);
      const encoder = new TextEncoder();
      const serializedBytes = encoder.encode(serializedRows).byteLength;
      expect(serializedBytes).toBeLessThan(2 * 1024 * 1024);
      expect(build(rows!, options).points).toEqual([]);
      console.info(
        "#11550 fixture row bound",
        JSON.stringify({
          inserted: insertedRows,
          returned: rows?.length,
          retained_limit: PRICE_SHARE_COMPOSITION_ROWS,
          sentinel_rows: 1,
          serialized_bytes: serializedBytes,
        }),
      );
    } finally {
      await pg.close();
    }
  });

  it("keeps a wholly read boundary day when the sentinel starts an older date", () => {
    const rows = Array.from(
      { length: PRICE_SHARE_COMPOSITION_ROWS },
      (_, netuid) => row(netuid, netuid === 0 ? 1 : 0),
    );
    rows.push(row(0, 1, "2026-10-16"));
    expect(build(rows, options).points.map((point) => point.day)).toEqual([
      "2026-10-17",
    ]);
    expect(
      build(rows.slice(0, PRICE_SHARE_COMPOSITION_ROWS), options).points,
    ).toHaveLength(1);
  });

  it("queries only closed dates, ordered by date and netuid descending", async () => {
    const { pg, query } = await fixture();
    try {
      await put(pg, [
        row(0),
        row(1),
        row(2, 1, "2026-10-16"),
        row(0, 1, "2026-10-18"),
        row(0, 1, "2026-08-22"),
      ]);
      expect(
        (await load({ query }, options))?.map((entry) => [
          entry.snapshot_date,
          entry.netuid,
        ]),
      ).toEqual([
        ["2026-10-17", 1],
        ["2026-10-17", 0],
        ["2026-10-16", 2],
      ]);
    } finally {
      await pg.close();
    }
  });

  it("declines absent bindings, absent query capability and transport failures", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await load(undefined, options)).toBeNull();
      expect(await load(null, options)).toBeNull();
      expect(await load({}, options)).toBeNull();
      expect(warn).not.toHaveBeenCalled();
      expect(
        await load(
          {
            async query() {
              throw new Error("fixture transport failure");
            },
          },
          options,
        ),
      ).toBeNull();
      // A failed read is named, never silently an empty window (#13734).
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
        event: "price-share-composition-read-failed",
        error: "fixture transport failure",
      });
    } finally {
      warn.mockRestore();
    }
  });
});
