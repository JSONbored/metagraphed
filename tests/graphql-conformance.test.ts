// The parts of the production GraphQL sweep that do not need production.
//
// The transport is the half that needs the live surface; the query it builds
// and the comparison it makes are not, and a comparison nobody can test
// offline is a comparison nobody checks — the same split
// tests/mcp-conformance.test.ts draws for its MCP sibling (#10215).
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { buildSchema, parse, validate } from "graphql";
import { SDL } from "../generated/graphql/schema.ts";
import { MCP_TOOL_ROUTES } from "../src/mcp-route-map.ts";
import {
  activityQuery,
  compareTopLevel,
  DELIBERATELY_UNPAIRED,
  feedQuery,
  formatReport,
  matchesSubject,
  restAloneDiffers,
  sameActivity,
  sameCandlePage,
  sameEvmPage,
  sameTurnoverWindow,
  serviceBindings,
  sharedQuoteBlock,
  sharedTaoWindow,
  withinMetagraphBlock,
} from "../scripts/check-cross-surface-values.ts";
import {
  execute,
  numericDivergences,
  planAll,
  planFor,
  restFixturePath,
} from "../scripts/check-graphql-conformance.ts";
import {
  BLOCK_EVENTS_HEIGHT,
  concreteRoute,
  EVM_TRANSACTION_SUBJECT,
  SUBJECTS,
  toolArguments,
} from "../scripts/conformance-subjects.ts";
import { mirroredRoute } from "../scripts/lib/graphql-mirrors.ts";

const schema = buildSchema(SDL);
const queryFields = schema.getQueryType()!.getFields();

describe("production comparison subjects", () => {
  test("REST paths, GraphQL queries and MCP inputs agree", () => {
    for (const [field, argument, value] of [
      ["domain_summary", "domain", SUBJECTS.tag],
      ["evm_address", "h160", SUBJECTS.h160],
      ["adapter", "slug", "gm"],
      ["provider", "slug", SUBJECTS.slug],
      ["provider_endpoints", "slug", SUBJECTS.slug],
      ["extrinsic", "ref", SUBJECTS.hash],
    ] as const) {
      const plan = planFor(queryFields[field]);
      assert.ok(plan?.mirrors);
      const path = concreteRoute(plan.mirrors);
      assert.ok(path?.split("/").includes(String(value)));
      assert.equal(restFixturePath(plan.mirrors), path);
      assert.ok(plan.query.includes(JSON.stringify(value)), field);
      assert.deepEqual(toolArguments(plan.mirrors), {
        context: SUBJECTS.context,
        [argument]: value,
      });
    }
  });

  test("an empty or unrelated provider, domain or extrinsic fails", () => {
    const slug = "opentensor";
    const provider = { id: slug };
    const detail = { provider };
    const args = { slug };
    const tool = "get_provider_detail";
    assert.ok(matchesSubject(tool, args, [detail, detail, provider]));
    assert.ok(!matchesSubject(tool, args, [detail, detail, {}]));
    const endpoints = "list_provider_endpoints";
    assert.ok(matchesSubject(endpoints, args, [detail, args, args]));
    assert.ok(!matchesSubject(endpoints, args, [detail, {}, args]));
    const domain = { domain: "agents" };
    const rows = [domain, { domain: "inference" }, domain] as const;
    assert.ok(!matchesSubject("get_domain_summary", domain, [...rows]));
    const ref = { ref: SUBJECTS.hash };
    const hit = { extrinsic: { extrinsic_hash: ref.ref } };
    assert.ok(matchesSubject("get_extrinsic", ref, [hit, hit, hit]));
    assert.ok(!matchesSubject("get_extrinsic", ref, [hit, hit, ref]));
  });

  test("the report names every unpaired operation beyond the first 20", () => {
    const unpaired = Array.from({ length: 37 }, (_, i) => `read_${i}`);
    const report = formatReport({
      triples: 0,
      compared: 0,
      declined: [],
      unpaired,
      exceptions: ["ask (/api/v1/ask) -- inference"],
      divergences: [],
      stale: [],
    });
    assert.deepEqual(
      report.split("\n").filter((line) => line.startsWith("  - ")),
      [...unpaired, "ask (/api/v1/ask) -- inference"].map(
        (line) => `  - ${line}`,
      ),
    );
  });

  // The sweep needs production, so it cannot say this on a pull request. A
  // read added without a mirror would otherwise wait for the next manual run.
  test("every routed read has a GraphQL mirror or a stated reason", () => {
    const mirrored = new Set(
      Object.values(queryFields).map((field) =>
        mirroredRoute(field.description),
      ),
    );
    const unpaired = Object.entries(MCP_TOOL_ROUTES)
      .filter(([, { route }]) => route !== null && !mirrored.has(route))
      .map(([tool]) => tool);
    assert.deepEqual(
      unpaired.sort(),
      Object.keys(DELIBERATELY_UNPAIRED).sort(),
    );
  });

  test("the registry feed is asked for as JSON and compared by its items", () => {
    const route = "/api/v1/feeds/registry";
    assert.equal(concreteRoute(route), `${route}.json`);
    assert.equal(toolArguments(route).kind, "registry");
    const feed = { items: [{ id: "a" }, { id: "b" }] };
    const other = { items: [{ id: "b" }, { id: "a" }] };
    assert.ok(matchesSubject("get_feed", {}, [feed, feed, feed]));
    assert.ok(!matchesSubject("get_feed", {}, [feed, other, feed]));
    assert.ok(!matchesSubject("get_feed", {}, [{}, {}, {}]));
  });
});

describe("neuron and validator reads at a shared metagraph block", () => {
  const start = { netuid: 64, block_number: 9_724_377 };
  const end = { ...start, block_number: 9_724_402 };

  test("a measured advance repeats all three reads once", async () => {
    const stamps = [start, end, end];
    let calls = 0;
    const held = await withinMetagraphBlock(
      64,
      async () => stamps.shift() ?? null,
      async () => ++calls,
    );
    assert.deepEqual(held, { block: end.block_number, answers: 2 });
    assert.equal(calls, 2);
  });

  test("a neuron refresh between MCP and GraphQL keeps the second triple", async () => {
    const stamps = [start, end, end];
    const triples = [
      [start, start, end],
      [end, end, end],
    ];
    const held = await withinMetagraphBlock(
      64,
      async () => stamps.shift() ?? null,
      async () => triples.shift(),
    );
    assert.deepEqual(held?.answers, [end, end, end]);
  });

  test("a stable disagreement still fails the exact comparison", async () => {
    const first = { earning_floor_units: 2325.150017944 };
    const next = { earning_floor_units: 2325.1548742 };
    let calls = 0;
    const held = await withinMetagraphBlock(
      64,
      async () => start,
      async () => {
        calls++;
        return { rest: first, mcp: next };
      },
    );
    assert.ok(held);
    assert.equal(calls, 1);
    const { rest, mcp } = held.answers;
    assert.equal(compareTopLevel(rest, mcp, "rest", "mcp").length, 1);
  });

  test("declines missing, wrong, reversed and repeatedly moving blocks", async () => {
    for (const stamps of [
      [null],
      [start, null],
      [start, { ...start, netuid: 7 }],
      [start, { ...start, block_number: 1.5 }],
      [end, start],
      [start, end, { ...end, block_number: end.block_number + 25 }],
    ]) {
      let calls = 0;
      const held = await withinMetagraphBlock(
        64,
        async () => stamps.shift() ?? null,
        async () => ++calls,
      );
      assert.equal(held, null);
      assert.ok(calls <= 2);
    }
  });
});

describe("finalized feed comparisons", () => {
  test("turnover coverage must agree with the snapshot dates on every surface", () => {
    const short = {
      window: "30d",
      start_date: "2026-12-02",
      end_date: "2026-12-14",
      covered_days: 12,
      requested_days: 30,
      window_truncated: true,
    };
    const full = {
      ...short,
      window: "7d",
      start_date: "2026-12-07",
      covered_days: 7,
      requested_days: 7,
      window_truncated: false,
    };
    assert.ok(sameTurnoverWindow(30, [short, short, short]));
    assert.ok(sameTurnoverWindow(7, [full, full, full]));
    for (const key of ["covered_days", "requested_days", "window_truncated"]) {
      const missing = { ...full, [key]: null };
      assert.equal(sameTurnoverWindow(7, [full, full, missing]), false);
    }
    const wrong = { ...short, covered_days: 30, window_truncated: false };
    assert.equal(sameTurnoverWindow(30, [wrong, wrong, wrong]), false);
    assert.equal(sameTurnoverWindow(30, [short, full, short]), false);
    assert.equal(sameTurnoverWindow(30, [{}]), false);
  });

  test("service bindings distinguish empty from unobserved", () => {
    const absent = { service_count: null, services: [] };
    assert.equal(serviceBindings(absent), null);
    assert.deepEqual(serviceBindings({ ...absent, service_count: 0 }), []);
    const item = { hotkey: "x", service_url: "https://example.org", set_at: 4 };
    const services = [{ ...item, captured_at: "2026-12-14T00:00:00Z" }];
    assert.deepEqual(serviceBindings({ service_count: 1, services }), [item]);
    assert.equal(serviceBindings({ service_count: 2, services }), null);
  });

  test("the three readers use one finalized candle page including its continuation", () => {
    const plan = planFor(queryFields.subnet_ohlc)!;
    const args = toolArguments(plan.mirrors!);
    const start = "2026-12-18T00:00:00.000Z";
    const candles = Array.from({ length: 24 }, (_, i) => ({
      bucket_start: Date.parse(start) + 3600000 * i,
      close: i + 1,
      close_usd: 2 * (i + 1),
      usd_per_tao: 2,
    }));
    const page = {
      netuid: 64,
      interval: "1h",
      next_before: start,
      candle_count: 168,
      candles,
    };
    assert.deepEqual(validate(schema, parse(plan.query)), []);
    for (const field of ["netuid", "limit", "before", "interval", "days"])
      assert.ok(
        plan.query.includes(`${field}: ${JSON.stringify(args[field])}`),
      );
    assert.ok(matchesSubject("get_subnet_ohlc", args, [page, page, page]));
    assert.ok(
      !matchesSubject("get_subnet_ohlc", args, [
        page,
        page,
        { ...page, interval: "1d" },
      ]),
    );
    assert.ok(sameCandlePage(page, structuredClone(page)));
    const unpriced = {
      ...page,
      candles: candles.map((c) => ({ ...c, close_usd: null })),
    };
    assert.ok(!sameCandlePage(page, unpriced));
    assert.ok(!sameCandlePage(unpriced, unpriced));
    for (const change of [
      { candles: [] },
      { candles: [...candles].reverse() },
      { candles: [{ ...candles[0], close: 19 }, ...candles.slice(1)] },
      { next_before: null },
      { candle_count: 24 },
    ]) {
      assert.ok(!sameCandlePage(page, { ...page, ...change }));
    }
    const reversed = { ...page, candles: [...candles].reverse() };
    assert.ok(!sameCandlePage(reversed, reversed));
  });

  test("EVM compares one cursor everywhere and keeps numeric limits", () => {
    const feed = feedQuery("list_evm_transactions");
    assert.ok(feed);
    assert.equal(feed.args.cursor, "9720945.194");
    assert.equal(feed.search.get("cursor"), feed.args.cursor);
    assert.equal(feed.args.limit, 25);
    assert.match(feed.query, /cursor: "9720945\.194", limit: 25/);
    assert.match(feed.query, /observed_at/);
    assert.deepEqual(validate(schema, parse(feed.query)), []);
    const tools = ["list_blocks", "list_extrinsics", "list_chain_events"];
    for (const tool of tools) {
      const bounds = feedQuery(tool);
      assert.ok(bounds);
      assert.deepEqual(validate(schema, parse(bounds.query)), []);
    }
    assert.equal(feedQuery("get_subnet_services"), null);
  });

  test("ordered transactions and millisecond timestamps must match", () => {
    const transactions = Array.from({ length: 25 }, (_, event_index) => ({
      event_index,
      observed_at: 1_797_255_648_000,
    }));
    const page = { count: 25, next_cursor: "9720909.311", transactions };
    assert.ok(sameEvmPage(page, structuredClone(page)));
    const reordered = { ...page, transactions: [...transactions].reverse() };
    assert.equal(sameEvmPage(page, reordered), false);
    const seconds = structuredClone(page);
    seconds.transactions[0]!.observed_at /= 1000;
    assert.equal(sameEvmPage(seconds, seconds), false);
    assert.equal(sameEvmPage(page, { ...page, transactions: [] }), false);
    assert.equal(sameEvmPage(page, { ...page, next_cursor: null }), false);
  });
});

describe("the newest blocks' event count", () => {
  const row = {
    window_blocks: 1000,
    groups: 92,
    total_groups: 92,
    total_events: 407_797,
  };

  test("three readers agree only on one head", () => {
    assert.equal(sameActivity([row, { ...row }, { ...row }]), true);
    assert.equal(
      sameActivity([row, { ...row }, { ...row, total_events: 407_795 }]),
      false,
    );
    assert.equal(sameActivity([{}, {}, {}]), false);
  });

  test("each attempt asks all three for the same new window", () => {
    assert.deepEqual(activityQuery("chain_events_stats", 2), {
      args: { blocks: 1002 },
      search: "blocks=1002",
      query:
        "{ chain_events_stats(blocks: 1002) { window_blocks groups total_groups total_events } }",
    });
  });
});

describe("production GraphQL transport", () => {
  const query = "{ runtime { current_spec_version } }";

  test("temporary HTML replies are retried before JSON decoding", async () => {
    const statuses = [429, 502, 503, 504];
    const answer = { data: { runtime: { current_spec_version: 502 } } };
    const fetchImpl = async () => {
      const status = statuses.shift();
      return status
        ? new Response("<!DOCTYPE html>", { status })
        : Response.json(answer);
    };
    assert.deepEqual(await execute(query, fetchImpl, 0), answer);
  });

  test("persistent and unexpected HTML are findings with bounded reads", async () => {
    for (const status of [503, 200]) {
      let calls = 0;
      const response = await execute(
        query,
        async () => {
          calls += 1;
          return new Response("<html>", { status });
        },
        0,
      );
      assert.equal(calls, status === 503 ? 5 : 1);
      assert.equal(
        response.errors[0].message,
        `Non-JSON GraphQL reply (HTTP ${status})`,
      );
    }
  });
});

describe("the GraphQL conformance sweep plans a real query per field", () => {
  test("every Query field is planned, or named as unfixtured", () => {
    const { plans, unfixtured } = planAll(schema);
    const total = Object.keys(queryFields).length;
    assert.equal(
      plans.length + unfixtured.length,
      total,
      "a field must be planned or reported, never silently skipped",
    );
    // The sweep's whole claim is coverage, so a fixture regression that halved
    // it must fail here rather than be reported as a clean run.
    assert.ok(
      plans.length > total * 0.95,
      `only ${plans.length} of ${total} fields are callable: ${unfixtured.join(", ")}`,
    );
  });

  test("every planned query parses", () => {
    // A generated query that does not parse would come back as an `errors[]`
    // finding and read exactly like a broken resolver.
    const { plans } = planAll(schema);
    for (const plan of plans) {
      assert.doesNotThrow(
        () => parse(plan.query),
        `${plan.field}: ${plan.query}`,
      );
    }
  });

  test("a field's required arguments are supplied, and its optional ones are not", () => {
    // The default answer is the one a caller gets first, and the one nothing
    // had ever checked.
    const plan = planFor(queryFields.subnet_registrations);
    assert.ok(plan);
    assert.match(plan.query, /^\{ subnet_registrations\(netuid: 64\) \{/);
    assert.ok(!plan.query.includes("window:"), plan.query);
  });

  test("adapter conformance queries the same published snapshot on both surfaces", () => {
    const plan = planFor(queryFields.adapter);
    assert.ok(plan);
    assert.match(plan.query, /^\{ adapter\(slug: "gm"\) \{/);
    assert.ok(plan.mirrors);
    assert.equal(restFixturePath(plan.mirrors), "/api/v1/adapters/gm");
  });

  test("EVM detail conformance uses one finalized transaction on every surface", () => {
    const { hash, route } = EVM_TRANSACTION_SUBJECT;
    const plan = planFor(queryFields.evm_transaction);
    assert.ok(plan);
    assert.equal(plan.mirrors, route);
    assert.ok(plan.query.startsWith(`{ evm_transaction(hash: "${hash}") {`));
    const concrete = `/api/v1/evm/transactions/${hash}`;
    assert.equal(restFixturePath(route), concrete);
    assert.equal(concreteRoute(route), concrete);
    assert.equal(toolArguments(route).hash, hash);
    assert.equal(toolArguments("/api/v1/extrinsics/{hash}").ref, SUBJECTS.hash);
  });

  test("comparison reads use the same subnet IDs and validator hotkeys", () => {
    for (const [field, parameter] of [
      ["compare", "netuids"],
      ["compare_validators", "hotkeys"],
    ] as const) {
      const plan = planFor(queryFields[field]);
      assert.ok(plan?.mirrors);
      assert.ok(plan.query.includes(`${parameter}: [`));
      const path = concreteRoute(plan.mirrors);
      assert.ok(path);
      assert.equal(restFixturePath(plan.mirrors), path);
      const query = new URL(path, "https://api.metagraph.sh").searchParams;
      assert.equal(query.get(parameter), String(SUBJECTS[parameter]));
      assert.deepEqual(
        toolArguments(plan.mirrors)[parameter],
        SUBJECTS[parameter],
      );
    }
  });

  test("REST fixture paths preserve other subjects and reject unknown placeholders", () => {
    assert.equal(
      restFixturePath("/api/v1/providers/{slug}"),
      "/api/v1/providers/opentensor",
    );
    assert.equal(restFixturePath("/api/v1/example/{unknown}"), null);
  });

  test("quotes match units and positions across three reads", () => {
    for (const field of ["subnet_stake_quote", "swap_quote", "stake_fee"]) {
      const plan = planFor(queryFields[field]);
      assert.ok(plan?.mirrors);
      assert.deepEqual(validate(schema, parse(plan.query)), []);
      const path = concreteRoute(plan.mirrors);
      assert.ok(path);
      assert.equal(restFixturePath(plan.mirrors), path);
      const params = new URL(path, "https://api.metagraph.sh").searchParams;
      const args = toolArguments(plan.mirrors);
      const expected =
        field === "stake_fee"
          ? {
              amount: "1000000000",
              origin_coldkey: SUBJECTS.ss58,
              destination_hotkey: SUBJECTS.ss58,
              destination_netuid: 64,
            }
          : field === "swap_quote"
            ? { amount: "1000000000", direction: "tao_for_alpha" }
            : { amount: 1 };
      for (const [name, value] of Object.entries(expected)) {
        assert.equal(params.get(name), String(value));
        assert.equal(args[name], value);
        assert.ok(plan.query.includes(`${name}: ${JSON.stringify(value)}`));
      }
    }
  });

  test("a simulation comparison requires one observed height", () => {
    const first = { block_number: 9_695_241 };
    const next = { block_number: 9_695_242 };
    assert.ok(sharedQuoteBlock([first, first, first]));
    assert.ok(!sharedQuoteBlock([first, next, next]));
    assert.ok(!sharedQuoteBlock([first, first, { block_number: null }]));
    assert.ok(!sharedQuoteBlock([{}, {}, {}]));
  });

  test("TAO/USD comparisons require the same first and last observations", () => {
    const plan = planFor(queryFields.tao_usd);
    assert.ok(plan);
    assert.deepEqual(validate(schema, parse(plan.query)), []);
    assert.match(plan.query, /oldest_observed_at/);
    assert.match(plan.query, /latest \{[^}]*observed_at/);
    const row = {
      oldest_observed_at: "2026-12-13T08:05:11Z",
      latest: { observed_at: "2026-12-14T08:03:59Z" },
    };
    const later = "2026-12-14T08:04:59Z";
    const next = { ...row, latest: { observed_at: later } };
    const aged = { ...row, oldest_observed_at: "2026-12-13T08:06:11Z" };
    assert.ok(sharedTaoWindow([row, row, row]));
    assert.ok(!sharedTaoWindow([row, next, next]));
    assert.ok(!sharedTaoWindow([row, aged, row]));
    assert.ok(!sharedTaoWindow([{}, {}, {}]));
    assert.ok(!sharedTaoWindow([row, row, { ...row, latest: null }]));
  });

  test("raw block events use a numeric height in MCP", () => {
    const plan = planFor(queryFields.block_chain_events);
    assert.ok(plan?.mirrors);
    assert.deepEqual(validate(schema, parse(plan.query)), []);
    assert.ok(plan.query.includes(`block_number: ${BLOCK_EVENTS_HEIGHT}`));
    const path = `/api/v1/blocks/${BLOCK_EVENTS_HEIGHT}/chain-events`;
    assert.equal(concreteRoute(plan.mirrors), path);
    assert.equal(restFixturePath(plan.mirrors), path);
    const args = toolArguments(plan.mirrors);
    assert.equal(args.block_number, BLOCK_EVENTS_HEIGHT);
    assert.ok(!("ref" in args));
  });

  test("an unknown required argument is still reported without a guess", () => {
    const example = buildSchema("type Query { foo(missing: Int!): Int }");
    assert.deepEqual(planAll(example).unfixtured, ["foo"]);
  });
});

describe("the mirrored route comes from the field's own description", () => {
  test("`Mirrors GET …` is read off the SDL", () => {
    assert.equal(
      mirroredRoute(
        "One subnet's health. Mirrors GET /api/v1/subnets/{netuid}/health.",
      ),
      "/api/v1/subnets/{netuid}/health",
    );
  });

  test("a field that names no route is compared against nothing", () => {
    assert.equal(mirroredRoute("A paginated index."), null);
    assert.equal(mirroredRoute(null), null);
  });

  test("most fields name one, or the comparison half is decorative", () => {
    const { plans } = planAll(schema);
    const mirrored = plans.filter((plan) => plan.mirrors).length;
    assert.ok(
      mirrored > 150,
      `only ${mirrored} fields declare the route they mirror`,
    );
  });
});

describe("the cross-surface comparison is deliberately narrow", () => {
  test("only REST differing alone warrants an uncached read", () => {
    const live = { block_number: 9_797_291, total: 4, entries: [1] };
    const cached = { ...live, block_number: 9_797_266 };
    assert.equal(restAloneDiffers(cached, live, live), true);
    assert.equal(restAloneDiffers(live, live, live), false);
    // The other two disagree, so no cache explains the difference.
    assert.equal(restAloneDiffers(cached, live, { ...live, total: 5 }), false);
    assert.equal(restAloneDiffers(live, live, { ...live, total: 5 }), false);
  });

  test("a number both surfaces report, and disagree on, is a finding", () => {
    // The #10246 class: same question, same second, two different totals.
    assert.deepEqual(
      numericDivergences({ transfer_count: 0 }, { transfer_count: 2859197 }),
      ["transfer_count: graphql 0, rest 2859197"],
    );
  });

  test("agreement is not a finding", () => {
    assert.deepEqual(numericDivergences({ total: 50 }, { total: 50 }), []);
  });

  test("a key only one surface reports is not compared", () => {
    // ~25 SDL types are resolver-built pagination views rather than mirrors of
    // an artifact. Diffing those wholesale is a category error that
    // manufactures findings — measured once at 161 reported, 3 real.
    assert.deepEqual(numericDivergences({ total: 50 }, { count: 40 }), []);
  });

  test("a key that is not a number on both sides is not compared", () => {
    assert.deepEqual(numericDivergences({ window: "7d" }, { window: 7 }), []);
    assert.deepEqual(numericDivergences({ limit: 50 }, { limit: "50" }), []);
  });

  test("a scalar answer has nothing to compare", () => {
    assert.deepEqual(numericDivergences(42, { total: 1 }), []);
    assert.deepEqual(numericDivergences(null, { total: 1 }), []);
  });
});
