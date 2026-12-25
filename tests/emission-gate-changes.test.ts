// The emission-gate change log (src/emission-gate-changes.ts, #9615).
//
// Two properties carry the weight, and both are about not overstating what the
// data says.
//
// `predates_capture` MUST SURVIVE TO THE PAYLOAD. The sampler writes a row the
// first time it OBSERVES a value, not the first time that value changed — so
// such a row has a null `previous_value` and is not a governance event at all.
// Serving it unflagged would present the start of our observation as a change,
// which is a fabricated finding on exactly the timeline someone would cite. The
// count is published for the same reason: a reader tallying governance events
// has to subtract them.
//
// AND THE FEED IS UNIONED IN SQL, not merged in JS. Three separate top-N reads
// would return the newest N of EACH table, so a quiet table would pad the page
// with old rows while a busy one lost recent ones — and "the newest N changes"
// would be neither. The ordering test below is what pins that.
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import { EmissionGateChangesArtifactSchema } from "../schemas-src/routes/emission-gate-changes.ts";
import { parseJsonBody } from "./row-type.ts";
import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, describe, test } from "vitest";
import { emissionGateFixture } from "./helpers/emission-gate-fixture.ts";

import {
  EMISSION_CHANGES_LIMIT_DEFAULT,
  EMISSION_CHANGES_LIMIT_MAX,
  EMISSION_CHANGE_KINDS,
  buildEmissionChanges,
  emissionChangesSql,
  loadEmissionChanges,
  loadEmissionChangesFeed,
} from "../src/emission-gate-changes.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

const T = 1_785_900_000_000;
let fixture: Awaited<ReturnType<typeof emissionGateFixture>>;

const storeHandle = () => fixture.binding.store;
const seed = (sql: string, params: unknown[]) => storeHandle().run(sql, params);
// The app history covers the SQL union used before the state store observes
// the typed parameter and subnet families.
const env = () => ({ NATIVE_READ_STORE: fixture.binding }) as unknown as Env;

async function param(
  at: number,
  {
    name = "emission_gate_exponent",
    value = 3 as number | null,
    prev = 2 as number | null,
    source = "governance",
    predates = false,
    block = 8_000_000 as number | null,
  } = {},
) {
  await seed(
    `INSERT INTO emission_gate_param_history
       (param, value, previous_value, source, block_number, observed_at, predates_capture)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [name, value, prev, source, block, at, predates],
  );
}
async function subnetSwitch(
  at: number,
  netuid = 7,
  enabled = true,
  prev: boolean | null = false,
  predates = false,
) {
  await seed(
    `INSERT INTO subnet_emission_enabled_history
       (netuid, enabled, previous_enabled, block_number, observed_at, predates_capture)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [netuid, enabled, prev, 8_000_000, at, predates],
  );
}
// The table's CHECK is two-armed: ONLY `subnet_ema_tao_flow` may carry a netuid,
// and it must also carry an ema_block; every other item must have both NULL.
// Encoding that here rather than passing them independently means a fixture
// cannot express a row production could not hold -- which is the whole reason
// this suite loads the real DDL.
async function flow(
  at: number,
  item: string = "net_tao_flow_enabled",
  netuid: number | null = null,
  isSet = false,
) {
  const subnetScoped = item === "subnet_ema_tao_flow";
  await seed(
    `INSERT INTO emission_flow_watch
       (item, netuid, is_set, ema_block, block_number, observed_at, predates_capture)
     VALUES (?, ?, ?, ?, ?, ?, FALSE)`,
    [
      item,
      subnetScoped ? (netuid ?? 12) : null,
      isSet,
      subnetScoped ? 8_000_000 : null,
      8_000_000,
      at,
    ],
  );
}

beforeAll(async () => {
  fixture = await emissionGateFixture();
});
beforeEach(async () => {
  await fixture.reset();
});
afterAll(async () => fixture?.close());

describe("predates_capture is never lost", () => {
  test("a first observation is flagged and counted separately", async () => {
    // The row shape the sampler writes when it first SEES a value: no previous
    // reading, so no change occurred.
    await param(T, { prev: null, predates: true });
    await param(T - 1000, { prev: 2, value: 3, predates: false });
    const card = buildEmissionChanges(await loadEmissionChanges(storeHandle()));
    const first = (card.changes as Row[])[0];
    assert.equal(first.predates_capture, true);
    assert.equal(first.previous_value, null);
    assert.equal((card.changes as Row[])[1].predates_capture, false);
    // The count is what lets a reader subtract non-events from a tally.
    assert.equal(card.change_count, 2);
    assert.equal(card.predates_capture_count, 1);
  });

  test("the flag is a boolean on every kind, not just params", async () => {
    await param(T, { predates: true });
    await subnetSwitch(T - 1, 7, true, null, true);
    await flow(T - 2);
    const card = buildEmissionChanges(await loadEmissionChanges(storeHandle()));
    for (const c of card.changes as Row[]) {
      assert.equal(typeof c.predates_capture, "boolean");
    }
    assert.equal(card.predates_capture_count, 2);
  });
});

describe("one feed, three shapes", () => {
  test("each kind carries only its own fields", async () => {
    await param(T);
    await subnetSwitch(T - 1);
    await flow(T - 2, "subnet_ema_tao_flow", 12, true);
    const changes = buildEmissionChanges(
      await loadEmissionChanges(storeHandle()),
    ).changes as Row[];
    const byKind = Object.fromEntries(changes.map((c) => [c.kind, c]));

    // A network-wide parameter has no subnet. `netuid: null` would read as
    // "some subnet, unknown", which is why the field is ABSENT.
    assert.equal("netuid" in byKind.param, false);
    assert.equal(byKind.param.param, "emission_gate_exponent");
    assert.equal(byKind.param.source, "governance");

    // A switch has no numeric value.
    assert.equal("value" in byKind.subnet, false);
    assert.equal(byKind.subnet.netuid, 7);
    assert.equal(byKind.subnet.enabled, true);
    assert.equal(byKind.subnet.previous_enabled, false);

    assert.equal(byKind.flow.item, "subnet_ema_tao_flow");
    assert.equal(byKind.flow.netuid, 12);
    assert.equal(byKind.flow.is_set, true);
    assert.equal("value" in byKind.flow, false);
  });

  test("state history and sampler-only settings share one newest-first limit", async () => {
    await param(T, {
      name: "block_emission_halvings",
      source: "runtime_recomputed",
      value: 2,
      prev: 1,
    });
    await param(T + 1, {
      name: "flow_gate_enabled",
      value: null,
      prev: null,
      predates: true,
    });
    await param(T + 2, { name: "emission_bar_rank", value: 16 });
    const state = {
      EMISSION_CHANGES_STATE_STORE: {
        rows: async (_limit: number, _kind: string, param?: string) =>
          param && param !== "emission_bar_rank"
            ? []
            : [
                {
                  kind: "param",
                  key: "emission_bar_rank",
                  value: 32,
                  observed_at: T - 1,
                },
              ],
      },
    };
    const read = async (param?: string, limit = 5) =>
      buildEmissionChanges(
        await loadEmissionChanges(
          storeHandle(),
          { kind: "param", param, limit },
          state,
        ),
      ).changes as Row[];
    assert.deepEqual(
      (await read()).map((row) => [row.param, row.value, row.predates_capture]),
      [
        ["flow_gate_enabled", null, true],
        ["block_emission_halvings", 2, false],
        ["emission_bar_rank", 32, false],
      ],
    );
    assert.equal((await read(undefined, 1))[0].param, "flow_gate_enabled");
    assert.equal((await read("block_emission_halvings"))[0].previous_value, 1);
    assert.equal((await read("flow_gate_enabled"))[0].value, null);
    assert.equal((await read("emission_bar_rank"))[0].value, 32);
  });

  test("an unrecognised source is nulled rather than published", () => {
    // It reaches the payload as an enum the contract declares.
    const card = buildEmissionChanges([
      { kind: "param", observed_at: T, key: "x", source: "vibes" },
    ]);
    assert.equal((card.changes as Row[])[0].source, null);
  });

  test("a non-0/1 boolean is null, never false", () => {
    // `false` would assert the switch was OFF; null says it was unreadable.
    const card = buildEmissionChanges([
      {
        kind: "subnet",
        observed_at: T,
        netuid: 7,
        enabled: 9,
        previous_enabled: null,
      },
    ]);
    assert.equal((card.changes as Row[])[0].enabled, null);
    assert.equal((card.changes as Row[])[0].previous_enabled, null);
  });
});

describe("the feed is unioned, not merged per table", () => {
  test("newest-first ordering holds ACROSS the three tables", async () => {
    // Interleaved on purpose: a per-table merge would group them.
    await param(T - 0);
    await flow(T - 10);
    await subnetSwitch(T - 20);
    await param(T - 30);
    await subnetSwitch(T - 40);
    const card = buildEmissionChanges(await loadEmissionChanges(storeHandle()));
    assert.deepEqual(
      (card.changes as Row[]).map((c) => c.kind),
      ["param", "flow", "subnet", "param", "subnet"],
    );
  });

  test("the limit is the newest N overall, not the newest N of each", async () => {
    // Five params newer than any switch. A per-table top-2 would return 2
    // params AND 2 switches; the union returns the 2 newest, both params.
    for (let i = 0; i < 5; i += 1) await param(T - i);
    await subnetSwitch(T - 100);
    const card = buildEmissionChanges(
      await loadEmissionChanges(storeHandle(), { limit: 2 }),
      { limit: 2 },
    );
    assert.equal(card.change_count, 2);
    assert.deepEqual(
      (card.changes as Row[]).map((c) => c.kind),
      ["param", "param"],
    );
  });

  test("?kind= restricts the union to one leg", async () => {
    await param(T);
    await subnetSwitch(T - 1);
    await flow(T - 2);
    for (const kind of EMISSION_CHANGE_KINDS) {
      const card = buildEmissionChanges(
        await loadEmissionChanges(storeHandle(), { kind }),
        { kind },
      );
      assert.equal(card.change_count, 1);
      assert.equal((card.changes as Row[])[0].kind, kind);
      assert.equal(card.kind, kind);
    }
  });

  test("the SQL names every leg it claims to", () => {
    const all = emissionChangesSql(10);
    for (const table of [
      "emission_gate_param_history",
      "subnet_emission_enabled_history",
      "emission_flow_watch",
    ]) {
      assert.match(all, new RegExp(table));
    }
    assert.match(all, /ORDER BY observed_at DESC LIMIT 10/);
    // A filtered read touches ONE table -- the others are not scanned.
    const only = emissionChangesSql(10, "param");
    assert.match(only, /emission_gate_param_history/);
    assert.doesNotMatch(only, /subnet_emission_enabled_history/);
  });
});

describe("the feed says how far the state has observed", () => {
  const observed = {
    params: { block: 9_000_100, ms: T },
    subnets: { block: 9_000_125, ms: T + 300_000 },
  };
  const stateWith = (store: Record<string, unknown>) => ({
    EMISSION_CHANGES_STATE_STORE: store,
  });
  const marks = (card: Row) => [
    card.params_observed_block,
    card.params_observed_at,
    card.subnets_observed_block,
    card.subnets_observed_at,
  ];

  test("both families' marks stand beside the changes, read first", async () => {
    const calls: string[] = [];
    const card = await loadEmissionChangesFeed(
      null,
      { limit: 5, kind: "subnet" },
      stateWith({
        observed: async () => {
          calls.push("observed");
          return observed;
        },
        rows: async () => {
          calls.push("rows");
          return [];
        },
      }),
    );
    // A pass landing between the two reads then leaves the changes covering
    // more than the marks claim, never less.
    assert.deepEqual(calls, ["observed", "rows"]);
    assert.deepEqual(marks(card), [
      9_000_100,
      new Date(T).toISOString(),
      9_000_125,
      new Date(T + 300_000).toISOString(),
    ]);
    // Nothing moved through those blocks: a measurement, not a missing read.
    assert.equal(card.change_count, 0);
    assert.equal(card.limit, 5);
    assert.equal(card.kind, "subnet");
    EmissionGateChangesArtifactSchema.parse(card);
  });

  test("a store with no marks, or none yet, claims none", async () => {
    const none = [null, null, null, null];
    const rows = async () => [];
    for (const env of [
      stateWith({ rows }),
      stateWith({ rows, observed: async () => null }),
      stateWith({
        rows,
        observed: async () => {
          throw new Error("down");
        },
      }),
      {},
    ]) {
      const card = await loadEmissionChangesFeed(
        { query: async () => [] } as never,
        {},
        env,
      );
      assert.deepEqual(marks(card), none);
      assert.equal(card.limit, null);
      EmissionGateChangesArtifactSchema.parse(card);
    }
  });

  test("a failed read of the changes claims no mark", async () => {
    // An empty feed beside a mark says nothing moved. A read that failed
    // cannot say that.
    const card = await loadEmissionChangesFeed(
      null,
      {},
      stateWith({
        observed: async () => observed,
        rows: async () => {
          throw new Error("down");
        },
      }),
    );
    assert.deepEqual(marks(card), [null, null, null, null]);
    assert.equal(card.change_count, 0);
  });
});

describe("buildEmissionChanges edges", () => {
  test("empty and unreadable inputs are cards, not throws", () => {
    for (const rows of [null, undefined, [], "nope" as unknown]) {
      const card = buildEmissionChanges(rows as never);
      assert.equal(card.change_count, 0);
      assert.equal(card.predates_capture_count, 0);
      assert.equal(card.latest_change_at, null);
      assert.deepEqual(card.changes, []);
    }
  });

  test("a row with no kind or no timestamp is dropped", () => {
    const card = buildEmissionChanges([
      { kind: null, observed_at: T },
      { kind: "param", observed_at: 0 },
      { kind: "param", observed_at: null },
      { kind: "param", observed_at: 1e300 },
      { kind: "param", observed_at: T, key: "ok" },
    ]);
    assert.equal(card.change_count, 1);
    assert.equal((card.changes as Row[])[0].param, "ok");
  });

  test("a non-integer block_number is null rather than rounded", () => {
    const card = buildEmissionChanges([
      { kind: "param", observed_at: T, block_number: 1.5 },
    ]);
    assert.equal((card.changes as Row[])[0].block_number, null);
  });

  test("no binding and a failed read both return null", async () => {
    assert.equal(await loadEmissionChanges(null), null);
    await storeHandle().run(
      "ALTER TABLE emission_flow_watch RENAME TO unavailable_emission_flow_watch",
    );
    try {
      assert.equal(await loadEmissionChanges(storeHandle()), null);
    } finally {
      await storeHandle().run(
        "ALTER TABLE unavailable_emission_flow_watch RENAME TO emission_flow_watch",
      );
    }
  });

  test("a non-numeric value reads as unmeasured, not zero", () => {
    // Number("junk") is NaN and Number(null) is 0 -- so a bare Number() would
    // publish a missing gate parameter as a REAL SETTING OF ZERO, on the feed
    // whose whole purpose is saying what the gate was set to.
    for (const bad of ["junk", undefined, null, {}]) {
      const card = buildEmissionChanges([
        { kind: "param", observed_at: T, key: "x", value: bad },
      ]);
      assert.equal((card.changes as Row[])[0].value, null);
    }
    // And a genuine zero survives as a zero.
    const zero = buildEmissionChanges([
      { kind: "param", observed_at: T, key: "x", value: 0 },
    ]);
    assert.equal((zero.changes as Row[])[0].value, 0);
  });

  test("zero rows yields an empty feed", async () => {
    // The D1 "no results object" premise retired with the envelope (#10909):
    // the owned query() answers rows or throws, so zero rows is the shape.
    const shim = { query: async () => [] };
    const rows = await loadEmissionChanges(shim as never);
    assert.deepEqual(rows, []);
  });

  test("the limit pair is what the contract publishes", () => {
    assert.equal(EMISSION_CHANGES_LIMIT_DEFAULT, 50);
    assert.equal(EMISSION_CHANGES_LIMIT_MAX, 200);
  });
});

describe("GET /api/v1/chain/governance/emission-changes", () => {
  const get = (p: string, e?: Env) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${p}`),
      e ?? env(),
      {} as unknown as ExecutionContext,
    );
  const body = async (res: Response) => {
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    const parsed = await parseJsonBody(
      res,
      successEnvelopeSchema(EmissionGateChangesArtifactSchema),
    );
    return parsed.data;
  };

  test("serves the feed", async () => {
    await param(T);
    await subnetSwitch(T - 1);
    const data = await body(
      await get("/api/v1/chain/governance/emission-changes"),
    );
    assert.equal(data.change_count, 2);
    assert.equal(data.limit, EMISSION_CHANGES_LIMIT_DEFAULT);
  });

  test("each surface selects a stored zero before limiting newer calculations", async () => {
    await param(T, { name: "price_gate_enabled", value: 0, prev: null });
    await param(T + 1, {
      name: "emission_gate_bar",
      source: "runtime_recomputed",
    });
    await subnetSwitch(T + 2);
    const path = "/api/v1/chain/governance/emission-changes";
    const rest = await body(
      await get(path + "?limit=1&param=price_gate_enabled"),
    );
    assert.equal(rest.kind, "param");
    assert.equal(rest.change_count, 1);
    const [setting] = rest.changes;
    assert.ok("param" in setting);
    assert.equal(setting.param, "price_gate_enabled");
    assert.equal(setting.value, 0);
    assert.equal(setting.previous_value, null);
    const gql = async (args: string) =>
      (await (
        await handleGraphQLRequest(
          new Request("https://api.metagraph.sh/api/v1/graphql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              query: `{ emission_changes(${args}) { kind changes { param value previous_value } } }`,
            }),
          }),
          env(),
        )
      ).json()) as Row;
    const response = await gql('param:"price_gate_enabled",limit:1');
    assert.deepEqual(response.data.emission_changes, {
      kind: "param",
      changes: [
        { param: "price_gate_enabled", value: 0, previous_value: null },
      ],
    });
    const tool = MCP_TOOLS.find((t) => t.name === "get_emission_changes")!;
    const call = (args: Row) =>
      tool.handler(args as never, { env: env() } as never);
    assert.deepEqual(
      await call({ param: "price_gate_enabled", kind: "param", limit: 1 }),
      rest,
    );
    assert.equal(
      (await get(path + "?kind=flow&param=price_gate_enabled")).status,
      400,
    );
    assert.equal((await get(path + "?param=unknown")).status, 400);
    assert.match(
      (await gql('kind:"subnet",param:"price_gate_enabled"')).errors[0].message,
      /requires kind/,
    );
    await assert.rejects(
      async () => call({ kind: "flow", param: "price_gate_enabled" }),
      /requires kind/,
    );
    await assert.rejects(
      async () => call({ param: "unknown" }),
      /tracked emission/,
    );
  });

  test("an empty log is the steady state, not a 404", async () => {
    const data = await body(
      await get("/api/v1/chain/governance/emission-changes"),
    );
    assert.equal(data.change_count, 0);
    assert.deepEqual(data.changes, []);
  });

  test("an unsupported kind is a 400", async () => {
    assert.equal(
      (await get("/api/v1/chain/governance/emission-changes?kind=nope")).status,
      400,
    );
  });

  test("an over-ceiling limit is rejected, not clamped", async () => {
    assert.equal(
      (
        await get(
          `/api/v1/chain/governance/emission-changes?limit=${EMISSION_CHANGES_LIMIT_MAX + 1}`,
        )
      ).status,
      400,
    );
  });

  test("an unknown query parameter is rejected", async () => {
    assert.equal(
      (await get("/api/v1/chain/governance/emission-changes?netuid=1")).status,
      400,
    );
  });

  test("no store bound is an empty feed rather than a 500", async () => {
    const data = await body(
      await get("/api/v1/chain/governance/emission-changes", {} as Env),
    );
    assert.equal(data.change_count, 0);
  });

  test("the path is exact, so a deeper path is not this route", async () => {
    const res = await get("/api/v1/chain/governance/emission-changes/extra");
    assert.notEqual(res.status, 200);
  });
});

describe("emission_changes over GraphQL and MCP", () => {
  test("GraphQL serves the same feed", async () => {
    await param(T, { predates: true, prev: null });
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ emission_changes { change_count predates_capture_count
            changes { kind observed_at predates_capture param value previous_value source } } }`,
        }),
      }),
      env(),
    );
    const card = (((await res.json()) as Row).data as Row)
      .emission_changes as Row;
    assert.equal(card.change_count, 1);
    assert.equal(card.predates_capture_count, 1);
    assert.equal((card.changes as Row[])[0].predates_capture, true);
  });

  test("GraphQL rejects an unsupported kind and clamps an over-max limit", async () => {
    const bad = async (q: string) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: q }),
        }),
        env(),
      );
      return ((await res.json()) as Row).errors as Row[];
    };
    assert.match(
      String(
        (await bad(`{ emission_changes(kind: "nope") { kind } }`))[0].message,
      ),
      /kind must be one of/,
    );
    // CLAMPS since #10316 -- the surface settled on clamping page bounds,
    // matching MCP. The `kind` vocabulary above still rejects, which is the
    // half the schema owns on every surface.
    const clamped = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ emission_changes(limit: ${EMISSION_CHANGES_LIMIT_MAX + 1}) { limit } }`,
        }),
      }),
      env(),
    );
    const body = (await clamped.json()) as Row;
    assert.equal(body.errors, undefined);
    assert.equal(
      (body.data as Row)?.emission_changes?.limit,
      EMISSION_CHANGES_LIMIT_MAX,
    );
  });

  test("the MCP tool warns a model not to overcount", async () => {
    await param(T);
    const tool = MCP_TOOLS.find((t) => t.name === "get_emission_changes");
    assert.ok(tool, "get_emission_changes is not registered");
    const card = (await tool.handler(
      { limit: EMISSION_CHANGES_LIMIT_MAX + 50 } as never,
      { env: env() } as never,
    )) as Row;
    assert.equal(card.limit, EMISSION_CHANGES_LIMIT_MAX);
    assert.equal(card.change_count, 1);
    // The single most misreadable field in this feed.
    assert.match(tool.description, /Subtract predates_capture_count/);
    assert.match(tool.description, /price_gate_enabled and flow_gate_enabled/);
    assert.match(tool.description, /0 means disabled and null means unset/);
    assert.match(tool.description, /flow_price_maturity_lambda/);
  });

  test("the MCP tool passes its kind filter through", async () => {
    await param(T);
    await subnetSwitch(T - 1);
    const tool = MCP_TOOLS.find((t) => t.name === "get_emission_changes");
    const card = (await tool!.handler(
      { kind: "subnet" } as never,
      { env: env() } as never,
    )) as Row;
    assert.equal(card.change_count, 1);
    assert.equal((card.changes as Row[])[0].kind, "subnet");
  });
});
