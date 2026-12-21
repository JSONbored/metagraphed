// Exercise the sync route's auth, size and shape checks, and run its
// diff-then-append statements against the migrated PostgreSQL tables.
import { ErrorEnvelopeSchema } from "../schemas-src/envelope.ts";
import { parseJsonBody } from "./row-type.ts";
import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import { handleRequest } from "../workers/api.ts";
import { emissionGateFixture } from "./helpers/emission-gate-fixture.ts";

const SECRET = "emission-gate-test-secret";
const ROUTE = "https://api.metagraph.sh/api/v1/internal/emission-gate-sync";
const OBSERVED_AT = Date.parse("2026-08-02T12:00:00Z");

let fixture: Awaited<ReturnType<typeof emissionGateFixture>>;
const store = () => fixture.binding.store;

function env(over: Record<string, unknown> = {}) {
  return {
    EMISSION_GATE_SYNC_SECRET: SECRET,
    NATIVE_PRODUCER_STORE: fixture.binding,
    ...over,
  } as unknown as Env;
}

// `token: null` omits the header entirely (an `undefined` argument would just
// re-trigger the destructuring default).
function syncRequest(
  body: string,
  {
    method = "POST",
    token = SECRET,
  }: { method?: string; token?: string | null } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== null) headers["x-emission-gate-sync-token"] = token;
  return new Request(ROUTE, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

// A full healthy observation: four params (one null -- exponent unset means
// the runtime default), two subnets, all four flow params unset, one EMA at
// exactly the frozen baseline (dormant) and one subnet with no entry.
function baseBody(over: Record<string, unknown> = {}) {
  return {
    block_number: 8_500_000,
    observed_at: OBSERVED_AT,
    current: {
      emission_gate_bar: 0.42,
      emission_bar_quantile: 0.75,
      emission_gate_exponent: null,
      block_emission_halvings: 2,
    },
    current_enabled: [
      [1, true],
      [2, false],
    ],
    flow_observations: [
      { item: "net_tao_flow_enabled", raw: null },
      { item: "flow_norm_exponent", raw: null },
      { item: "tao_flow_cutoff", raw: null },
      { item: "flow_ema_smoothing_factor", raw: null },
    ],
    current_ema: [
      [1, { block: 8_466_530 }],
      [2, null],
    ],
    ...over,
  };
}

async function syncSummary(res: Response) {
  const body: unknown = await res.json();
  assert.ok(typeof body === "object" && body !== null);
  assert.ok(
    "ok" in body &&
      "block_number" in body &&
      "gate_param_rows" in body &&
      "subnet_enabled_rows" in body &&
      "flow_watch_rows" in body &&
      "flow_alertable" in body &&
      "subnets_seen" in body &&
      "ema_entries_seen" in body &&
      "alertable" in body,
  );
  assert.equal(body.ok, true);
  assert.ok(typeof body.block_number === "number");
  assert.ok(typeof body.gate_param_rows === "number");
  assert.ok(typeof body.subnet_enabled_rows === "number");
  assert.ok(typeof body.flow_watch_rows === "number");
  assert.ok(typeof body.flow_alertable === "number");
  assert.ok(typeof body.subnets_seen === "number");
  assert.ok(typeof body.ema_entries_seen === "number");
  assert.ok(Array.isArray(body.alertable));
  return body;
}

async function post(body: unknown, environment = env()) {
  return handleRequest(
    syncRequest(typeof body === "string" ? body : JSON.stringify(body)),
    environment,
    {},
  );
}

async function count(table: (typeof fixture.binding.tables)[number]) {
  const row = await store().first<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  assert.ok(row);
  return row.n;
}

beforeAll(async () => {
  fixture = await emissionGateFixture();
});
beforeEach(async () => {
  await fixture.reset();
});
afterAll(async () => fixture?.close());

// --- auth / caps boundary ----------------------------------------------------

test("rejects non-POST before checking auth (405)", async () => {
  const res = await handleRequest(
    syncRequest("", { method: "GET" }),
    env(),
    {},
  );
  assert.equal(res.status, 405);
});

test("503s when EMISSION_GATE_SYNC_SECRET is unprovisioned", async () => {
  const res = await handleRequest(
    syncRequest("{}"),
    // A store, but no secret: the secret check must come FIRST, so a
    // deployment that can reach the store still refuses unauthenticated writes.
    env({ EMISSION_GATE_SYNC_SECRET: undefined }),
    {},
  );
  assert.equal(res.status, 503);
  assert.equal(
    (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
    "emission_gate_sync_unavailable",
  );
});

test("401s when the token header is missing", async () => {
  const res = await handleRequest(
    syncRequest("{}", { token: null }),
    env(),
    {},
  );
  assert.equal(res.status, 401);
  assert.equal(
    (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
    "emission_gate_sync_unauthorized",
  );
});

test("401s on a wrong token", async () => {
  const res = await handleRequest(
    syncRequest("{}", { token: "wrong" }),
    env(),
    {},
  );
  assert.equal(res.status, 401);
});

test("503s when no store is bound", async () => {
  const res = await handleRequest(
    syncRequest("{}"),
    { EMISSION_GATE_SYNC_SECRET: SECRET } as unknown as Env,
    {},
  );
  assert.equal(res.status, 503);
  assert.equal(
    (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
    "emission_gate_sync_unavailable",
  );
});

test("413s a body over the byte cap", async () => {
  const res = await post(`{"pad":"${"x".repeat(1_000_001)}"}`);
  assert.equal(res.status, 413);
  assert.equal(
    (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
    "emission_gate_sync_body_too_large",
  );
});

test("400s a non-JSON body", async () => {
  const res = await post("not json");
  assert.equal(res.status, 400);
  assert.equal(
    (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
    "emission_gate_sync_invalid_body",
  );
});

// --- body shape --------------------------------------------------------------

const malformed: [string, unknown][] = [
  ["a JSON scalar", "5"],
  ["JSON null", "null"],
  ["a JSON array", "[]"],
  ["a negative block_number", baseBody({ block_number: -1 })],
  ["a non-integer block_number", baseBody({ block_number: 1.5 })],
  ["a zero observed_at", baseBody({ observed_at: 0 })],
  ["a missing observed_at", baseBody({ observed_at: undefined })],
  ["a null current", baseBody({ current: null })],
  ["an array current", baseBody({ current: [] })],
  ["an inherited parameter", baseBody({ current: { constructor: 1 } })],
  [
    "a non-boolean price gate",
    baseBody({ current: { price_gate_enabled: 2 } }),
  ],
  ["a fractional flow gate", baseBody({ current: { flow_gate_enabled: 0.1 } })],
  ["a fractional rank", baseBody({ current: { emission_bar_rank: 0.1 } })],
  ["a negative rank", baseBody({ current: { emission_bar_rank: -1 } })],
  ["a rank over u16", baseBody({ current: { emission_bar_rank: 65536 } })],
  [
    "a negative maturity",
    baseBody({ current: { flow_price_maturity_lambda: -1 } }),
  ],
  [
    "an oversized maturity",
    baseBody({ current: { flow_price_maturity_lambda: 2 ** 65 } }),
  ],
  ["an untracked gate parameter", baseBody({ current: { theta: 0.4 } })],
  [
    "a string parameter value",
    baseBody({ current: { emission_gate_bar: "0.42" } }),
  ],
  ["a non-array current_enabled", baseBody({ current_enabled: {} })],
  [
    "an oversized current_enabled",
    baseBody({ current_enabled: new Array(10_001).fill([1, true]) }),
  ],
  ["a non-array enabled pair", baseBody({ current_enabled: [5] })],
  ["a 3-tuple enabled pair", baseBody({ current_enabled: [[1, true, 0]] })],
  ["a non-integer netuid", baseBody({ current_enabled: [["1", true]] })],
  ["a negative netuid", baseBody({ current_enabled: [[-1, true]] })],
  ["an over-range netuid", baseBody({ current_enabled: [[70_000, true]] })],
  ["a non-boolean enabled value", baseBody({ current_enabled: [[1, "yes"]] })],
  ["a non-array flow_observations", baseBody({ flow_observations: {} })],
  [
    "an oversized flow_observations",
    baseBody({ flow_observations: new Array(10_001).fill(null) }),
  ],
  ["a null flow observation", baseBody({ flow_observations: [null] })],
  ["an array flow observation", baseBody({ flow_observations: [[]] })],
  [
    "a non-string flow item",
    baseBody({ flow_observations: [{ item: 5, raw: null }] }),
  ],
  [
    "an untracked flow item",
    baseBody({ flow_observations: [{ item: "bogus", raw: null }] }),
  ],
  [
    "a numeric flow raw",
    baseBody({ flow_observations: [{ item: "tao_flow_cutoff", raw: 5 }] }),
  ],
  [
    "an oversized flow raw",
    baseBody({
      flow_observations: [
        { item: "tao_flow_cutoff", raw: `0x${"a".repeat(300)}` },
      ],
    }),
  ],
  ["a non-array current_ema", baseBody({ current_ema: {} })],
  ["a scalar EMA entry value", baseBody({ current_ema: [[1, 5]] })],
  ["an array EMA entry value", baseBody({ current_ema: [[1, [8]]] })],
  ["an EMA entry without a block", baseBody({ current_ema: [[1, {}]] })],
  ["a negative EMA block", baseBody({ current_ema: [[1, { block: -1 }]] })],
];

for (const [what, body] of malformed) {
  test(`400s ${what}`, async () => {
    const res = await post(body);
    assert.equal(res.status, 400);
    assert.equal(
      (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
      "emission_gate_sync_invalid_body",
    );
    assert.equal(
      await count("emission_gate_param_history"),
      0,
      "nothing written",
    );
  });
}

test("400s a non-finite parameter value (JSON 1e999 parses to Infinity)", async () => {
  const raw = JSON.stringify(baseBody()).replace(
    '"emission_gate_bar":0.42',
    '"emission_gate_bar":1e999',
  );
  const res = await post(raw);
  assert.equal(res.status, 400);
});

// --- first run / idempotence --------------------------------------------------

test("first run appends predates_capture rows for every key, none alertable", async () => {
  const res = await post(baseBody());
  assert.equal(res.status, 200);
  const summary = await syncSummary(res);
  assert.deepEqual(summary, {
    ok: true,
    block_number: 8_500_000,
    gate_param_rows: 4,
    subnet_enabled_rows: 2,
    flow_watch_rows: 4,
    flow_alertable: 0,
    subnets_seen: 2,
    ema_entries_seen: 2,
    alertable: [],
  });
  assert.equal(await count("emission_gate_param_history"), 4);
  assert.equal(await count("subnet_emission_enabled_history"), 2);
  assert.equal(await count("emission_flow_watch"), 4);
  const bar = await store().first(
    "SELECT value, previous_value, source, predates_capture FROM emission_gate_param_history WHERE param = 'emission_gate_bar'",
  );
  assert.deepEqual(bar, {
    value: 0.42,
    previous_value: null,
    source: "runtime_recomputed",
    predates_capture: true,
  });
  // The unset exponent is recorded as a NULL reading, not skipped.
  const exponent = await store().first(
    "SELECT value FROM emission_gate_param_history WHERE param = 'emission_gate_exponent'",
  );
  assert.deepEqual(exponent, { value: null });
});

test("a second identical POST inserts nothing (idempotent no-change run)", async () => {
  await post(baseBody());
  const res = await post(baseBody());
  assert.equal(res.status, 200);
  const summary = await syncSummary(res);
  assert.equal(summary.gate_param_rows, 0);
  assert.equal(summary.subnet_enabled_rows, 0);
  assert.equal(summary.flow_watch_rows, 0);
  assert.equal(await count("emission_gate_param_history"), 4);
  assert.equal(await count("subnet_emission_enabled_history"), 2);
  assert.equal(await count("emission_flow_watch"), 4);
});

// --- real changes -------------------------------------------------------------

test("gate storage starts as observations and preserves explicit zero and resets", async () => {
  const sample = async (
    offset: number,
    current: Record<string, number | null>,
  ) =>
    syncSummary(
      await post(
        baseBody({
          block_number: 9_751_811 + offset,
          observed_at: OBSERVED_AT + offset,
          current,
        }),
      ),
    );
  const initial = {
    flow_gate_enabled: null,
    price_gate_enabled: 1,
    emission_bar_rank: 65535,
    flow_price_maturity_lambda: 0.5,
  };
  assert.equal((await sample(0, initial)).gate_param_rows, 4);
  assert.equal((await sample(1, initial)).gate_param_rows, 0);
  assert.equal(
    (
      await sample(2, {
        ...initial,
        flow_gate_enabled: 0,
        emission_bar_rank: 0,
      })
    ).gate_param_rows,
    2,
  );
  assert.equal(
    (await sample(3, { flow_gate_enabled: null })).gate_param_rows,
    1,
  );
  const rows = await store().query(
    "SELECT value, previous_value, predates_capture, source FROM emission_gate_param_history WHERE param = 'flow_gate_enabled' ORDER BY id",
  );
  assert.deepEqual(rows, [
    {
      value: null,
      previous_value: null,
      predates_capture: true,
      source: "governance",
    },
    {
      value: 0,
      previous_value: null,
      predates_capture: false,
      source: "governance",
    },
    {
      value: null,
      previous_value: 0,
      predates_capture: false,
      source: "governance",
    },
  ]);
});

test("a moved parameter appends one history row carrying previous_value", async () => {
  await post(baseBody());
  const res = await post(
    baseBody({
      block_number: 8_500_100,
      observed_at: OBSERVED_AT + 60_000,
      current: {
        emission_gate_bar: 0.5,
        emission_bar_quantile: 0.75,
        // null -> 3 IS a change: an explicit set to the default is governance.
        emission_gate_exponent: 3,
        block_emission_halvings: 2,
      },
    }),
  );
  const summary = await syncSummary(res);
  assert.equal(summary.gate_param_rows, 2);
  const bar = await store().first(
    "SELECT value, previous_value, block_number, predates_capture FROM emission_gate_param_history WHERE param = 'emission_gate_bar' ORDER BY id DESC LIMIT 1",
  );
  assert.deepEqual(bar, {
    value: 0.5,
    previous_value: 0.42,
    block_number: 8_500_100,
    predates_capture: false,
  });
  const exponent = await store().first(
    "SELECT value, previous_value FROM emission_gate_param_history WHERE param = 'emission_gate_exponent' ORDER BY id DESC LIMIT 1",
  );
  assert.deepEqual(exponent, { value: 3, previous_value: null });
});

test("an enablement flip appends one row per flipped subnet, both directions", async () => {
  await post(baseBody());
  const res = await post(
    baseBody({
      observed_at: OBSERVED_AT + 60_000,
      current_enabled: [
        [1, false],
        [2, true],
      ],
    }),
  );
  const summary = await syncSummary(res);
  assert.equal(summary.subnet_enabled_rows, 2);
  const rows = await store().query(
    "SELECT netuid, enabled, previous_enabled FROM subnet_emission_enabled_history WHERE NOT predates_capture ORDER BY netuid",
  );
  assert.deepEqual(rows, [
    { netuid: 1, enabled: false, previous_enabled: true },
    { netuid: 2, enabled: true, previous_enabled: false },
  ]);
});

test("a flow parameter becoming set (then unset) is recorded and alertable both times", async () => {
  await post(baseBody());
  const set = await post(
    baseBody({
      flow_observations: [
        { item: "net_tao_flow_enabled", raw: "0x01" },
        { item: "flow_norm_exponent", raw: null },
        { item: "tao_flow_cutoff", raw: null },
        { item: "flow_ema_smoothing_factor", raw: null },
      ],
    }),
  );
  const setSummary = await syncSummary(set);
  assert.equal(setSummary.flow_watch_rows, 1);
  assert.equal(setSummary.flow_alertable, 1);
  assert.deepEqual(setSummary.alertable, [
    { item: "net_tao_flow_enabled", netuid: null },
  ]);
  const unset = await post(baseBody());
  const unsetSummary = await syncSummary(unset);
  assert.equal(unsetSummary.flow_alertable, 1);
  const rows = await store().query(
    "SELECT is_set FROM emission_flow_watch WHERE item = 'net_tao_flow_enabled' AND NOT predates_capture ORDER BY id",
  );
  assert.deepEqual(rows, [{ is_set: true }, { is_set: false }]);
});

test("an EMA advanced past the frozen baseline is recorded and alertable", async () => {
  await post(baseBody());
  const res = await post(
    baseBody({
      current_ema: [
        [1, { block: 8_466_530 }],
        [2, null],
        [3, { block: 8_466_531 }],
      ],
    }),
  );
  const summary = await syncSummary(res);
  assert.equal(summary.flow_watch_rows, 1);
  assert.equal(summary.ema_entries_seen, 3);
  assert.deepEqual(summary.alertable, [
    { item: "subnet_ema_tao_flow", netuid: 3 },
  ]);
  const row = await store().first(
    "SELECT netuid, is_set, ema_block, predates_capture FROM emission_flow_watch WHERE item = 'subnet_ema_tao_flow'",
  );
  assert.deepEqual(row, {
    netuid: 3,
    is_set: true,
    ema_block: 8_466_531,
    predates_capture: false,
  });
});

// --- degradation --------------------------------------------------------------

test("a late write failure returns 502 and rolls back all three histories", async () => {
  // The flow-watch inserts follow both parameter and enablement inserts.
  await store().run(
    "ALTER TABLE emission_flow_watch ADD CONSTRAINT reject_fixture_flow CHECK (item <> 'flow_ema_smoothing_factor')",
  );
  try {
    const res = await post(baseBody());
    assert.equal(res.status, 502);
    assert.equal(
      (await parseJsonBody(res, ErrorEnvelopeSchema)).error.code,
      "emission_gate_sync_failed",
    );
    for (const table of fixture.binding.tables)
      assert.equal(await count(table), 0, table);
  } finally {
    await store().run(
      "ALTER TABLE emission_flow_watch DROP CONSTRAINT reject_fixture_flow",
    );
  }
  assert.equal((await post(baseBody())).status, 200);
});

test("a first run binds booleans in one transaction for all ten inserts", async () => {
  const transaction = vi.spyOn(store(), "transaction");
  try {
    const res = await post(baseBody());
    assert.equal(res.status, 200);
    assert.equal(transaction.mock.calls.length, 1);
    const [statements] = transaction.mock.calls[0]!;
    assert.equal(statements.length, 10);
    const inserts = statements.filter((statement) =>
      statement.text.includes("INSERT INTO subnet_emission_enabled_history"),
    );
    assert.equal(inserts.length, 2);
    // previous_enabled is null on a first sighting.
    assert.deepEqual(inserts[0]!.values?.slice(0, 3), [1, true, null]);
    assert.equal(inserts[0]!.values?.[5], true);
    assert.equal(inserts[1]!.values?.[1], false, "netuid 2 is disabled");
    const row = await store().first(
      "SELECT enabled, previous_enabled FROM subnet_emission_enabled_history WHERE netuid = 1",
    );
    assert.deepEqual(row, { enabled: true, previous_enabled: null });
  } finally {
    transaction.mockRestore();
  }
});
