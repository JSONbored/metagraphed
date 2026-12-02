// The relation routes and tools (ADR 0029 phase 5) end to end over the store
// seam: GET /api/v1/accounts/{ss58}/relations and GET /api/v1/admin-actions
// through the real router, and get_account_relations / get_admin_actions
// through the MCP registry -- the decline with no store bound, a page from a
// bound one, and every parameter the routes refuse. The reads themselves are
// tested on PostgreSQL in tests/account-relations.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { handleRequest, isMainnetOnlyApiPath } from "../workers/api.ts";
import { DEGRADED_HEADER } from "../workers/edge-cache.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { isFinneySs58Address } from "../src/finney-ss58.ts";
import { parseRelationsCursor } from "../src/account-relations.ts";
import { RELATIONS_CURSOR_PATTERN } from "../schemas-src/query-params.ts";
import {
  AccountRelationsArtifactSchema,
  AdminActionsArtifactSchema,
} from "../schemas-src/routes/account-relations.ts";

type Row = Record<string, unknown>;

// The Substrate development account: a valid address, and its public key.
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const ALICE_KEY =
  "d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
const BOB_KEY =
  "8eaf04151687736326c9fea17e25fc5287613693c912909cb226aa4794f26a48";
// Address-shaped, with a checksum that does not hold.
const MISTYPED = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQZ";

const coverage = {
  complete_from: "9626600",
  complete_through: "9626700",
  derived: true,
};
const proxyAdded = {
  block_number: "9626662",
  event_index: 5,
  extrinsic_index: 3,
  pallet: "Proxy",
  method: "ProxyAdded",
  family: "proxy",
  account: ALICE_KEY,
  counterparty: BOB_KEY,
  netuid: null,
  item_hash: null,
  item_id: null,
  amount: null,
  args: { delay: 0 },
  detail: null,
  produced_at_ms: "1796124096000",
};
const tempoSet = {
  block_number: "9626669",
  extrinsic_index: 21,
  signer: ALICE,
  via: null,
  pallet: "AdminUtils",
  call: "sudo_set_tempo",
  netuid: 19,
  success: true,
  args: { netuid: 19, tempo: 99 },
  produced_at_ms: "1796124096000",
};

/** A relations store that records what each read was asked. */
function fakeStore() {
  const asked: { account: unknown[]; adminActions: unknown[] } = {
    account: [],
    adminActions: [],
  };
  return {
    asked,
    store: {
      coverage: async () => coverage,
      account: async (publicKey: string, options: unknown) => {
        asked.account.push([publicKey, options]);
        return { coverage, rows: [proxyAdded] };
      },
      adminActions: async (options: unknown) => {
        asked.adminActions.push(options);
        return { coverage, rows: [tempoSet] };
      },
    },
  };
}

describe("the routes, through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown = {}) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );

  test("no bound store is the schema-stable decline on both, marked degraded", async () => {
    const relations = await get(`/api/v1/accounts/${ALICE}/relations`);
    assert.equal(relations.status, 200);
    assert.equal(relations.headers.get(DEGRADED_HEADER), "tier_unavailable");
    const body = (await relations.json()) as { data: Row; meta: Row };
    AccountRelationsArtifactSchema.parse(body.data);
    assert.deepEqual(
      [
        body.data.account,
        body.data.family,
        body.data.coverage,
        body.data.limit,
        body.data.next_cursor,
        body.data.event_count,
        body.data.events,
      ],
      [ALICE, null, null, 50, null, null, []],
    );
    assert.equal(
      body.meta.artifact_path,
      `/metagraph/accounts/${ALICE}/relations.json`,
    );
    const actions = await get("/api/v1/admin-actions");
    assert.equal(actions.status, 200);
    assert.equal(actions.headers.get(DEGRADED_HEADER), "tier_unavailable");
    const data = ((await actions.json()) as { data: Row }).data;
    AdminActionsArtifactSchema.parse(data);
    assert.deepEqual(
      [data.netuid, data.coverage, data.limit, data.action_count, data.actions],
      [null, null, 50, null, []],
    );
  });

  test("a bound store serves a page, asked exactly what the caller asked", async () => {
    const { asked, store } = fakeStore();
    const env = { RELATIONS_STORE: store };
    const relations = await get(
      `/api/v1/accounts/${ALICE}/relations?family=proxy&cursor=9626670.0&limit=1`,
      env,
    );
    assert.equal(relations.status, 200);
    assert.equal(relations.headers.get(DEGRADED_HEADER), null);
    const body = AccountRelationsArtifactSchema.parse(
      ((await relations.json()) as { data: unknown }).data,
    );
    assert.deepEqual(asked.account, [
      [
        ALICE_KEY,
        { family: "proxy", before: { block: 9626670, index: 0 }, limit: 1 },
      ],
    ]);
    assert.equal(body.family, "proxy");
    assert.equal(body.event_count, 1);
    // A full page names the next, older one.
    assert.equal(body.next_cursor, "9626662.5");
    assert.deepEqual(
      [
        body.events[0]!.role,
        body.events[0]!.account,
        body.events[0]!.block_number,
      ],
      ["account", ALICE, 9626662],
    );
    const actions = await get(
      "/api/v1/admin-actions?netuid=19&cursor=9626670.0",
      env,
    );
    const data = AdminActionsArtifactSchema.parse(
      ((await actions.json()) as { data: unknown }).data,
    );
    assert.deepEqual(asked.adminActions, [
      { netuid: 19, before: { block: 9626670, index: 0 }, limit: 50 },
    ]);
    assert.equal(data.netuid, 19);
    // A short page is the last one.
    assert.equal(data.next_cursor, null);
    assert.equal(data.actions[0]!.call, "sudo_set_tempo");
  });

  test("both routes spend the caller's data budget, and a spent one reads no store", async () => {
    const { asked, store } = fakeStore();
    let limited = 0;
    const env = {
      RELATIONS_STORE: store,
      DATA_RATE_LIMITER: {
        limit() {
          limited += 1;
          return Promise.resolve({ success: false });
        },
      },
    };
    const relations = await get(`/api/v1/accounts/${ALICE}/relations`, env);
    assert.equal(relations.status, 429);
    const actions = await get("/api/v1/admin-actions", env);
    assert.equal(actions.status, 429);
    assert.equal(limited, 2);
    assert.deepEqual(asked, { account: [], adminActions: [] });
    // A malformed address is refused before the budget is charged.
    const mistyped = await get(`/api/v1/accounts/${MISTYPED}/relations`, env);
    assert.equal(mistyped.status, 400);
    assert.equal(limited, 2);
  });

  test("a mistyped address is a 400, an unshaped one names no route", async () => {
    assert.equal(isFinneySs58Address(MISTYPED), false);
    const { store } = fakeStore();
    const mistyped = await get(`/api/v1/accounts/${MISTYPED}/relations`, {
      RELATIONS_STORE: store,
    });
    assert.equal(mistyped.status, 400);
    assert.match(await mistyped.text(), /invalid_ss58/);
    assert.equal((await get("/api/v1/accounts/nobody/relations")).status, 404);
  });

  test("every parameter the routes do not publish, or publish otherwise, is a 400", async () => {
    for (const path of [
      `/api/v1/accounts/${ALICE}/relations?family=transfer`,
      `/api/v1/accounts/${ALICE}/relations?cursor=9626662`,
      `/api/v1/accounts/${ALICE}/relations?cursor=1234567890123456.0`,
      `/api/v1/accounts/${ALICE}/relations?limit=0`,
      `/api/v1/accounts/${ALICE}/relations?limit=201`,
      `/api/v1/accounts/${ALICE}/relations?offset=50`,
      "/api/v1/admin-actions?netuid=65536",
      "/api/v1/admin-actions?cursor=a.b",
      "/api/v1/admin-actions?limit=201",
      "/api/v1/admin-actions?family=proxy",
    ]) {
      const response = await get(path);
      assert.equal(response.status, 400, path);
      assert.match(await response.text(), /invalid_query/, path);
    }
  });

  test("mainnet only: a testnet address has no variant of either", async () => {
    // The router's gate, which also keeps both out of the account edge cache
    // (tests/account-edge-cache.test.ts), and the 404 a testnet caller sees.
    assert.ok(isMainnetOnlyApiPath(`/api/v1/accounts/${ALICE}/relations`));
    assert.ok(isMainnetOnlyApiPath("/api/v1/admin-actions"));
    assert.equal(
      (await get(`/api/v1/testnet/accounts/${ALICE}/relations`)).status,
      404,
    );
    assert.equal((await get("/api/v1/testnet/admin-actions")).status, 404);
  });
});

test("the published cursor pattern and the parser refuse the same values", () => {
  for (const value of [
    "0.0",
    "9626662.5",
    "123456789012345.123456789",
    "1234567890123456.0",
    "1.1234567890",
    "9626662",
    ".5",
    "9626662.",
    "a.b",
    "-1.0",
    "1.0 ",
    "",
  ]) {
    let parsed = true;
    try {
      parseRelationsCursor(value);
    } catch {
      parsed = false;
    }
    assert.equal(RELATIONS_CURSOR_PATTERN.test(value), parsed, value);
  }
});

describe("the MCP tools", () => {
  const tool = (name: string) => {
    const found = MCP_TOOLS.find((t) => t.name === name);
    assert.ok(found, `${name} must be registered`);
    return found as { handler: (a: Row, c: unknown) => Promise<unknown> };
  };

  test("no store is the decline, as on the routes", async () => {
    const relations = AccountRelationsArtifactSchema.parse(
      await tool("get_account_relations").handler({ ss58: ALICE }, { env: {} }),
    );
    assert.deepEqual(
      [relations.coverage, relations.event_count, relations.limit],
      [null, null, 50],
    );
    const actions = AdminActionsArtifactSchema.parse(
      await tool("get_admin_actions").handler({}, { env: {} }),
    );
    assert.deepEqual([actions.coverage, actions.action_count], [null, null]);
  });

  test("a bound store serves both, the page clamped to the route's bound", async () => {
    const { asked, store } = fakeStore();
    const env = { RELATIONS_STORE: store };
    const relations = AccountRelationsArtifactSchema.parse(
      await tool("get_account_relations").handler(
        { ss58: ALICE, family: "proxy", cursor: "9626670.2", limit: 999 },
        { env },
      ),
    );
    assert.deepEqual(asked.account, [
      [
        ALICE_KEY,
        { family: "proxy", before: { block: 9626670, index: 2 }, limit: 200 },
      ],
    ]);
    assert.equal(relations.limit, 200);
    assert.equal(relations.events.length, 1);
    const actions = AdminActionsArtifactSchema.parse(
      await tool("get_admin_actions").handler({ netuid: 19 }, { env }),
    );
    assert.deepEqual(asked.adminActions, [
      { netuid: 19, before: null, limit: 50 },
    ]);
    assert.equal(actions.actions.length, 1);
  });

  test("a mistyped address, family, cursor or subnet is refused, never read", async () => {
    const { asked, store } = fakeStore();
    const env = { RELATIONS_STORE: store };
    for (const [name, args, message] of [
      ["get_account_relations", { ss58: MISTYPED }, /finney SS58/],
      ["get_account_relations", { ss58: ALICE, family: "transfer" }, /family/],
      ["get_account_relations", { ss58: ALICE, cursor: "9626662" }, /cursor/],
      ["get_admin_actions", { cursor: "1234567890123456.0" }, /cursor/],
      ["get_admin_actions", { netuid: 65536 }, /netuid/],
    ] as const) {
      await assert.rejects(tool(name).handler(args, { env }), message);
    }
    assert.deepEqual(asked, { account: [], adminActions: [] });
  });
});
