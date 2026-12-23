import { installNativeSurfaceFixtures } from "./helpers/native-surface-fixtures.ts";
installNativeSurfaceFixtures();
import { nativeDetailReaders } from "./helpers/native-detail-readers.ts";
// Two views of one stream must not be able to disagree (#9260, #9263).
//
// Both defects this file guards were found the same way: one route answered
// with rows while another route over the SAME underlying stream answered
// empty, and nothing in the suite noticed because each route's own tests
// asserted only that route's shape. A schema-stable empty is indistinguishable
// from a measured zero, so "the payload is well-formed" was never the property
// that mattered -- agreement between the views was.
//
// These tests therefore assert ACROSS routes, deliberately, and are the only
// tests in the suite that do so for these two pairs:
//
//   /blocks/{n}          event_count > 0   vs  /blocks/{n}/chain-events
//   /accounts/{ss58}     the summary card  vs  /accounts/{ss58}/events
//
// A view is allowed to DECLINE (503). What it may not do is claim a tier
// answered and hand back nothing while its twin hands back rows.
import assert from "node:assert/strict";
import { visibleInWindow } from "./helpers/scan-window.ts";
import {
  accountSigningFixture,
  SIGNING_WITNESS_BLOCK,
} from "./helpers/account-signing-fixture.ts";
import { beforeEach, describe, test, vi, afterEach } from "vitest";
import { resetModuleState } from "../src/module-state-registry.ts";

// The hot tier is Postgres now (#10179), reached through `new Client(...)`
// inside src/read-store.ts -- and every view here is entered through
// `handleRequest(request, env, ctx)` or a tool handler, neither of which takes
// a store. Mocking the `pg` module is the seam; see tests/helpers/pg-mock.ts
// for why it is a module mock and why the controller is built in vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { DEFAULT_BLOCKS_SEAM } from "../src/blocks-cold-tier.ts";
import { resetDecodeWatermarkCache } from "../src/decode-watermark.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { jsonBody } from "./row-type.ts";

// r2-sql's breakers are module-global by design (an account rate limit and an
// upstream outage are both account-wide facts). Tests here deliberately fail a
// tier read, and the global setup resets per FILE -- too coarse when one test's
// opened breaker would decline the next test's query.
afterEach(() => resetModuleState());

const SEAM = DEFAULT_BLOCKS_SEAM; // 8_759_336
/** A block in the ~8.76M-block range that answered `events: []` for all of
 * history: below the decode seam, so the lakehouse owns it outright. */
const HISTORIC = 1_000;
const SS58 = "5Fv5t8frGG3MKtahp4WafKPmT5xZDbqWf8aFZpXyvjHTgzzx";

beforeEach(() => resetDecodeWatermarkCache());

/** The 21 events block 1,000's own header advertises, in read order. */
const CHAIN_EVENTS = Array.from({ length: 21 }, (_, index) => ({
  block_number: HISTORIC,
  event_index: index,
  pallet: "System",
  method: index === 0 ? "ExtrinsicSuccess" : "NewAccount",
  args: JSON.stringify({ index }),
  phase: "ApplyExtrinsic",
  extrinsic_index: 0,
  observed_at: 1_679_350_140_004,
}));

const ACCOUNT_EVENT = {
  block_number: 8_763_529,
  event_index: 213,
  extrinsic_index: 22,
  event_kind: "TimelockedWeightsCommitted",
  hotkey: SS58,
  coldkey: null,
  netuid: 46,
  uid: null,
  amount_tao: null,
  alpha_amount: null,
  observed_at: 1_785_759_000_000,
};

/**
 * ONE lakehouse behind every route in a test, answering by query shape.
 *
 * Sharing the engine across both views is the point: a stub that fed the two
 * routes different rows could not detect a disagreement, only assert one.
 */
function lakehouse() {
  const queries: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const sql = JSON.parse(String(init.body)).query as string;
    queries.push(sql);
    let rows: Record<string, unknown>[] = [];
    if (sql.includes("FROM chain.blocks")) {
      rows = [
        {
          block_number: HISTORIC,
          block_hash: `0x${"a5".repeat(32)}`,
          parent_hash: `0x${"e1".repeat(32)}`,
          author: null,
          extrinsic_count: 8,
          // The header the route has always published for this block, and the
          // number the body contradicted.
          event_count: 21,
          spec_version: 102,
          observed_at: 1_679_350_140_004,
        },
      ];
    } else if (sql.includes("FROM chain.chain_events")) {
      rows = CHAIN_EVENTS;
    } else if (sql.includes("GROUP BY event_kind")) {
      rows = [
        {
          kind: "TimelockedWeightsCommitted",
          netuid: 46,
          count: 100,
          fb: 8700000,
          lb: 8763529,
          fo: 1785000000000,
          lo: 1785759000000,
        },
      ];
    } else if (sql.includes("GROUP BY netuid")) {
      // Its own read since #9282 -- R2 SQL refuses an ungrouped
      // count(DISTINCT) over this table (40015, scan budget exceeded).
      // Checked before the cap probe: both select count(*), only this groups.
      rows = [{ sc: 1 }];
    } else if (sql.includes("min(block_number) AS fb")) {
      rows = [
        {
          c: 100,
          fb: 8_700_000,
          lb: 8_763_529,
          fo: 1_785_000_000_000,
          lo: 1_785_759_000_000,
        },
      ];
    } else if (sql.includes("count(*) AS c FROM (")) {
      rows = [{ c: 100 }];
    } else if (sql.includes("FROM chain.account_events")) {
      rows = visibleInWindow(sql, [ACCOUNT_EVENT]);
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: { rows } }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return queries;
}

/** The registration `/subnets` serves for this hotkey, which the card must
 * reproduce exactly rather than approximate. */
const NEURON_ROW = {
  netuid: 46,
  uid: 232,
  stake_tao: "54085.698671464",
  validator_permit: 1,
  active: 1,
};

/**
 * An env with a lakehouse, an EMPTY hot tier, and a native neuron view holding
 * one neuron.
 *
 * The neuron comes from the native view rather than a statement answer: the
 * card's registrations leg (what #9263 found missing) reads that view alone,
 * while the blocks hot tier must return nothing (the whole first describe is
 * about the LAKEHOUSE answering for a historic block). A single `rows` would
 * feed the block header a neuron and the assertions would pass on the wrong
 * tier.
 *
 * Matched by regex, not substring, because the statement text arrives verbatim
 * from src/ -- multi-line, with its own indentation.
 */
function env(withSigning = false) {
  pg.control.answers = [
    // The blocks hot tier's watermark probe: bound, present, and holding
    // nothing -- which is what routes a historic block to the cold tier.
    {
      match: /SELECT\s+MIN\(block_number\)/i,
      rows: [{ floor: null, head: null, observed: null }],
    },
  ];
  // Everything else the hot tier asks answers empty, as the D1 fake did.
  pg.control.rows = [];
  return {
    NATIVE_PROJECTIONS: "enabled",
    [NATIVE_FIXTURE_ENV]: "cfut_test",
    ...pgMockEnv(),
    NEURON_VIEW_STORE: { rows: async () => [NEURON_ROW] },
    ...(withSigning ? accountSigningFixture() : {}),
  } as never;
}

beforeEach(() => {
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.queries.length = 0;
});

function req(path: string) {
  return new Request(`https://api.metagraph.sh${path}`);
}

/** One GraphQL POST against the same env the REST assertions use. */
async function gql(query: string, environment: unknown) {
  const res = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    }),
    environment as Env,
  );
  return {
    status: res.status,
    body: (await res.json()) as {
      data: Record<string, unknown>;
      errors?: { extensions?: { code?: string } }[];
    },
  };
}

describe("a block's header and its chain-event body agree", () => {
  test("a header with event_count 21 is not answered by an empty body", async () => {
    // #9260 exactly: /blocks/1000 advertised event_count 21 while
    // /blocks/1000/chain-events served `count: 0` with `ok: true`.
    lakehouse();
    nativeDetailReaders({
      blocks: [
        {
          block_number: HISTORIC,
          block_hash: `0x${"a5".repeat(32)}`,
          parent_hash: `0x${"e1".repeat(32)}`,
          author: null,
          extrinsic_count: 8,
          event_count: 21,
          spec_version: 102,
          observed_at: 1679350140004,
        },
      ],
      chain_events: CHAIN_EVENTS,
    });
    const header = await jsonBody(
      await handleRequest(
        req(`/api/v1/blocks/${HISTORIC}`),
        env(),
        {} as never,
      ),
    );
    const advertised = header.data.block.event_count as number;
    assert.ok(advertised > 0, "fixture must model a block that HAD events");

    const res = await handleRequest(
      req(`/api/v1/blocks/${HISTORIC}/chain-events`),
      env(),
      {} as never,
    );
    const body = await jsonBody(res);
    if (res.status !== 200) {
      // Declining is allowed. Claiming to have answered is not.
      assert.equal(body.ok, false);
      return;
    }
    assert.notEqual(
      body.data.count,
      0,
      `header advertises ${advertised} events; the body must not serve 0 ` +
        `from a tier that reports it answered (source ${body.meta.source})`,
    );
    assert.equal(body.data.count, advertised);
    // And it must say which store served: the chain core (ADR 0033).
    assert.equal(body.meta.source, "chain-detail-hot-tier");
  });

  test("the MCP tool over the same block sees the same rows", async () => {
    // GraphQL's block_chain_events resolver reuses this loader unchanged, so
    // one assertion covers both agent-facing surfaces.
    lakehouse();
    const tool = MCP_TOOLS.find((t) => t.name === "get_block_chain_events");
    assert.ok(tool);
    const out = (await tool.handler(
      { block_number: HISTORIC } as never,
      {
        env: env(),
      } as never,
    )) as Record<string, unknown>;
    assert.equal(out.event_count, 21);
    assert.equal((out.events as unknown[]).length, 21);
  });

  test("a block genuinely without chain events still answers zero", async () => {
    // The property is agreement, not "never empty" -- a measured zero must
    // still be servable, or the fix would just move the lie.
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const sql = JSON.parse(String(init.body)).query as string;
      const rows = sql.includes("FROM chain.blocks")
        ? [{ block_number: SEAM - 5, event_count: 0, extrinsic_count: 0 }]
        : [];
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: { rows } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const res = await handleRequest(
      req(`/api/v1/blocks/${SEAM - 5}/chain-events`),
      env(),
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await jsonBody(res);
    assert.equal(body.data.count, 0);
    assert.equal(body.meta.source, "chain-detail-hot-tier");
  });
});

describe("an account's summary card and its event feed agree", () => {
  test("a summary is not empty for an account whose /events returns rows", async () => {
    // #9263 exactly: /events returned 100 while the summary reported
    // recent_events 0, event_kinds 0 and registrations 0.
    lakehouse();
    const feed = await jsonBody(
      await handleRequest(
        req(`/api/v1/accounts/${SS58}/events?limit=10`),
        env(),
        {} as never,
      ),
    );
    const kinds = new Set(
      (feed.data.events as Record<string, unknown>[]).map((e) => e.event_kind),
    );
    assert.ok(kinds.size > 0, "fixture must model an account WITH events");

    const res = await handleRequest(
      req(`/api/v1/accounts/${SS58}`),
      env(true),
      {} as never,
    );
    assert.equal(res.status, 200);
    const card = (await jsonBody(res)).data;
    const activity = card.activity as Record<string, unknown>;
    assert.equal(activity.tx_count, 2);
    assert.equal(activity.last_tx_block, SIGNING_WITNESS_BLOCK);
    assert.notEqual(
      (card.recent_events as unknown[]).length,
      0,
      "the feed returned events; the card must not claim there are none",
    );
    // The card's kind breakdown must COVER what the feed serves -- a kind the
    // feed reports and the card omits is the same disagreement in miniature.
    const cardKinds = new Set(
      (card.event_kinds as Record<string, unknown>[]).map((k) => k.kind),
    );
    for (const kind of kinds) {
      assert.ok(
        cardKinds.has(kind),
        `card omits event kind ${String(kind)} that /events reports`,
      );
    }
  });

  test("the card's registrations match what /subnets serves for the same hotkey", async () => {
    // The leg that was STILL missing after #9257 wired the event half.
    lakehouse();
    const card = (
      await jsonBody(
        await handleRequest(
          req(`/api/v1/accounts/${SS58}`),
          env(true),
          {} as never,
        ),
      )
    ).data;
    assert.deepEqual(card.registrations, [
      {
        netuid: 46,
        uid: 232,
        stake_tao: 54085.698671464,
        voting_weight: 54085.698671464,
        validator_permit: true,
        active: true,
      },
    ]);
  });

  test("a lakehouse that cannot answer DECLINES with a typed 503", async () => {
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 500,
      }) as unknown as Response) as unknown as typeof fetch;
    const res = await handleRequest(
      req(`/api/v1/accounts/${SS58}`),
      env(true),
      {} as never,
    );
    assert.equal(res.status, 503);
    assert.equal(
      res.headers.get("x-metagraph-error-code"),
      "account_summary_unavailable",
    );
    const body = await jsonBody(res);
    assert.equal(body.ok, false);
    assert.match(body.error.message, /temporarily unavailable/);
    assert.equal(body.meta.ss58, SS58);
  });

  test("the MCP tool declines the same failure rather than zeroing the card", async () => {
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 500,
      }) as unknown as Response) as unknown as typeof fetch;
    const tool = MCP_TOOLS.find((t) => t.name === "get_account");
    assert.ok(tool);
    await assert.rejects(
      tool.handler(
        { ss58: SS58 } as never,
        {
          env: env(true),
          readArtifact: async () => ({ ok: false }),
        } as never,
      ),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "account_summary_unavailable");
        return true;
      },
    );
  });

  test("the MCP tool serves the SAME card REST does when the tiers answer", async () => {
    lakehouse();
    const tool = MCP_TOOLS.find((t) => t.name === "get_account");
    assert.ok(tool);
    const card = (await tool.handler(
      { ss58: SS58 } as never,
      { env: env(true), readArtifact: async () => ({ ok: false }) } as never,
    )) as Record<string, unknown>;
    assert.equal(card.event_count, 100);
    const activity = card.activity as Record<string, unknown>;
    assert.equal(activity.tx_count, 2);
    assert.equal(activity.last_tx_block, SIGNING_WITNESS_BLOCK);
    assert.equal((card.recent_events as unknown[]).length, 1);
    assert.equal((card.registrations as unknown[]).length, 1);
    // The entity-label join is unchanged and tier-independent; with no
    // entities artifact it is legitimately empty, on every surface.
    assert.deepEqual(card.labels, []);
  });

  test("GraphQL answers with the same card, and raises on the same failure", async () => {
    lakehouse();
    const query =
      `{ account(ss58: "${SS58}") { ss58 event_count ` +
      `event_kinds { kind count } recent_events { block_number } ` +
      `activity { tx_count last_tx_block } ` +
      `registrations { netuid uid validator_permit } } }`;
    const ok = await gql(query, env(true));
    assert.equal(ok.status, 200);
    const card = ok.body.data.account as Record<string, unknown>;
    assert.equal(card.event_count, 100);
    assert.deepEqual(card.activity, {
      tx_count: 2,
      last_tx_block: SIGNING_WITNESS_BLOCK,
    });
    assert.equal((card.recent_events as unknown[]).length, 1);
    assert.deepEqual(card.registrations, [
      { netuid: 46, uid: 232, validator_permit: true },
    ]);

    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 500,
      }) as unknown as Response) as unknown as typeof fetch;
    const failed = await gql(query, env(true));
    // A nullable field, so the error nulls just this field -- but it IS an
    // error, not a zeroed card presented as an answer.
    assert.equal(failed.body.data.account, null);
    assert.ok(
      failed.body.errors?.find(
        (e) => e.extensions?.code === "account_summary_unavailable",
      ),
      "GraphQL must raise rather than resolve an all-zero summary",
    );
  });
});
