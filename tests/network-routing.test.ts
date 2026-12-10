import path from "node:path";
import assert from "node:assert/strict";
import { beforeAll, describe, test } from "vitest";
import { handleRequest } from "../workers/api.ts";
import { createLocalArtifactEnv, repoRoot } from "../scripts/lib.ts";
import { buildNetworkRegistry } from "../scripts/build-network-registry.ts";
import type { Row } from "./row-type.ts";

const ORIGIN = "https://api.metagraph.sh";
const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

// Build the testnet registry from the committed snapshot so the data-present
// assertions don't depend on a prior `npm run build`. `local` is intentionally
// never built — it stays the no-data network for the 404 cases.
beforeAll(async () => {
  await buildNetworkRegistry({
    prefix: "testnet",
    snapshotPath: path.join(repoRoot, "registry/native/test-subnets.json"),
  });
});

async function get(env: Row, pathname: string, init?: RequestInit) {
  const res = await handleRequest(
    new Request(`${ORIGIN}${pathname}`, init),
    env as unknown as Env,
    {},
  );
  let body: Row | null;
  try {
    body = JSON.parse(await res.clone().text());
  } catch {
    body = null;
  }
  return { res, body: body as Row };
}

describe("multi-network routing prefix (Phase 1)", () => {
  test("mainnet + finney aliases serve the same data as the bare path", async () => {
    const env = createLocalArtifactEnv();
    const bare = await get(env, "/api/v1/subnets");
    const mainnet = await get(env, "/api/v1/mainnet/subnets");
    const finney = await get(env, "/api/v1/finney/subnets");

    assert.equal(bare.res.status, 200);
    assert.equal(mainnet.res.status, 200);
    assert.equal(finney.res.status, 200);

    const count = (b: Row) => b.data?.subnets?.length;
    assert.ok(count(bare.body) > 0);
    assert.equal(count(mainnet.body), count(bare.body));
    assert.equal(count(finney.body), count(bare.body));
    // The alias resolves to the unprefixed mainnet artifact key.
    assert.equal(mainnet.body.meta.artifact_path, "/metagraph/subnets.json");
  });

  test("bare paths are unchanged (no prefix → implicit mainnet)", async () => {
    const env = createLocalArtifactEnv();
    const { res, body } = await get(env, "/api/v1/coverage");
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.meta.artifact_path, "/metagraph/coverage.json");
  });

  test("a friendly per-subnet route still resolves under the mainnet alias", async () => {
    const env = createLocalArtifactEnv();
    const bare = await get(env, "/api/v1/subnets/7");
    const aliased = await get(env, "/api/v1/mainnet/subnets/7");
    assert.equal(bare.res.status, 200);
    assert.equal(aliased.res.status, 200);
    assert.equal(
      aliased.body.data?.subnet?.netuid,
      bare.body.data?.subnet?.netuid,
    );
  });

  test("repeated default aliases are canonicalized without recursive dispatch", async () => {
    const env = createLocalArtifactEnv();
    const aliases = Array.from({ length: 12000 }, (_, index) =>
      index % 2 === 0 ? "mainnet" : "finney",
    ).join("/");
    const bare = await get(env, "/api/v1/subnets");
    const aliased = await get(env, `/api/v1/${aliases}/subnets`);

    assert.equal(aliased.res.status, bare.res.status);
    assert.equal(
      aliased.body.data?.subnets?.length,
      bare.body.data?.subnets?.length,
    );
  });

  test("mainnet + finney aliases preserve dynamic mainnet routes", async () => {
    const env = createLocalArtifactEnv();

    for (const route of [
      "/api/v1/registry/leaderboards",
      "/api/v1/health/trends",
      "/api/v1/subnets/7/health/trends",
    ]) {
      const bare = await get(env, route);
      const mainnet = await get(
        env,
        route.replace("/api/v1/", "/api/v1/mainnet/"),
      );
      const finney = await get(
        env,
        route.replace("/api/v1/", "/api/v1/finney/"),
      );

      assert.equal(
        mainnet.res.status,
        bare.res.status,
        `mainnet alias for ${route}`,
      );
      assert.equal(
        finney.res.status,
        bare.res.status,
        `finney alias for ${route}`,
      );
    }

    const askInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "What is subnet 7?" }),
    };
    const bareAsk = await get(env, "/api/v1/ask", askInit);
    const mainnetAsk = await get(env, "/api/v1/mainnet/ask", askInit);
    const finneyAsk = await get(env, "/api/v1/finney/ask", askInit);

    assert.notEqual(bareAsk.res.status, 405);
    assert.equal(mainnetAsk.res.status, bareAsk.res.status);
    assert.equal(finneyAsk.res.status, bareAsk.res.status);
  });

  test("testnet route serves network-partitioned data from the testnet key", async () => {
    const env = createLocalArtifactEnv();
    const { res, body } = await get(env, "/api/v1/testnet/subnets");
    assert.equal(res.status, 200);
    assert.ok(body.data.subnets.length > 50);
    assert.equal(body.data.network, "test");
    assert.equal(body.meta.artifact_path, "/metagraph/testnet/subnets.json");

    // The contact fields (issue #344) must be projected on the testnet index
    // too, not just mainnet (regression: testnet buildIndexEntry was missed).
    for (const entry of body.data.subnets) {
      assert.equal(
        typeof entry.contact_present,
        "boolean",
        `testnet ${entry.netuid}: contact_present must be a boolean`,
      );
      assert.ok(
        "discord" in entry && "discord_url" in entry,
        `testnet ${entry.netuid}: discord fields must be projected`,
      );
    }

    // Testnet netuids are independent of mainnet — a testnet subnet exists that
    // mainnet doesn't enumerate, proving cross-network isolation.
    const detail = await get(env, "/api/v1/testnet/subnets/11");
    assert.equal(detail.res.status, 200);
    assert.equal(detail.body.data.subnet.netuid, 11);
  });

  test("pagination Link header keeps the /testnet/ prefix (#1686)", async () => {
    const env = createLocalArtifactEnv();
    // The /{network}/ segment is stripped before dispatch, so the Link header
    // must re-insert it — otherwise a client walking testnet via the next link
    // would silently cross over to the mainnet collection.
    const { res } = await get(
      env,
      "/api/v1/testnet/subnets?sort=netuid&limit=1&cursor=0",
    );
    assert.equal(res.status, 200);
    const link = res.headers.get("link");
    assert.ok(link, "a paginated testnet response must carry a Link header");
    const next = link.match(/<([^>]+)>;\s*rel="next"/);
    assert.ok(next, "the Link header must advertise rel=next");
    assert.equal(new URL(next[1]).pathname, "/api/v1/testnet/subnets");
  });

  test("testnet subnet details do not receive mainnet live economics", async () => {
    const economicsBlob = {
      schema_version: 1,
      captured_at: new Date().toISOString(),
      summary: { with_economics_count: 1 },
      subnets: [
        {
          netuid: 1,
          name: "MAINNET economics row for netuid 1",
          emission_share: 1,
          validators: 123,
          miners: 456,
        },
      ],
    };
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: {
        async get(key: string) {
          return key === "economics:current" ? economicsBlob : null;
        },
      },
    });

    const detail = await get(env, "/api/v1/testnet/subnets/1");

    assert.equal(detail.res.status, 200);
    assert.equal(
      detail.body.meta.artifact_path,
      "/metagraph/testnet/subnets/1.json",
    );
    assert.equal(detail.body.data.subnet.netuid, 1);
    // The point of this test is that the MAINNET live-economics KV must not
    // reach a testnet card -- not that a testnet card has no economics at all.
    // Those were the same assertion only while the testnet builder nested its
    // economics inside `subnet`, where nothing read them (#10790); it now
    // writes them at the artifact level the way mainnet always has, so the
    // check has to say what it means.
    const economics = detail.body.data.economics as Record<string, unknown>;
    assert.ok(economics, "testnet serves its OWN economics block");
    assert.notEqual(
      economics.name,
      "MAINNET economics row for netuid 1",
      "the mainnet economics:current KV must not reach a testnet card",
    );
    assert.equal(
      (detail.body.data.subnet as Record<string, unknown>).economics,
      undefined,
      "and it is never nested back inside `subnet`, which no consumer reads",
    );
  });

  test("testnet publishes its own economics artifact (#8227)", async () => {
    const env = createLocalArtifactEnv();
    const { res, body } = await get(env, "/api/v1/testnet/economics");

    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    // Served from the testnet key, never the mainnet economics artifact.
    assert.equal(body.meta.artifact_path, "/metagraph/testnet/economics.json");
    assert.equal(body.data.network, "test");
    assert.ok(Array.isArray(body.data.subnets));
    // The committed snapshot predates the economics fetcher (#1032), so the
    // row set is legitimately empty here -- the point is that the artifact
    // builds and serves rather than 404ing, and that the summary still counts
    // every subnet. A snapshot WITH economics populates subnets[] instead;
    // buildEconomicsArtifact filters on presence, so both shapes are valid.
    assert.equal(body.data.summary.subnet_count > 0, true);
    assert.equal(
      body.data.summary.with_economics_count,
      body.data.subnets.length,
    );
  });

  test("local network route 404s cleanly (no data published)", async () => {
    const env = createLocalArtifactEnv();
    const { res } = await get(env, "/api/v1/local/coverage");
    assert.equal(res.status, 404);
  });

  test("subnets resolve by chain name (native_slug) on mainnet + testnet (regression: #331)", async () => {
    const env = createLocalArtifactEnv();
    // "apex" is the on-chain name of netuid 1 (curated slug is sn-1) — the name
    // agents discover it by. A chain name must resolve on both networks,
    // including testnet where there are no curated overlay slugs at all.
    const mainnet = await get(env, "/api/v1/subnets/apex");
    assert.equal(mainnet.res.status, 200);
    assert.equal(mainnet.body.data.subnet.netuid, 1);

    // Testnet netuid 30 set its own identity name, "talos".
    const testnet = await get(env, "/api/v1/testnet/subnets/talos");
    assert.equal(testnet.res.status, 200);
    assert.equal(testnet.body.data.subnet.netuid, 30);

    // Testnet netuid 1 sets no identity, so its "apex" is the runtime's
    // default name (#13802), which is no owner's name to route by.
    assert.equal(
      (await get(env, "/api/v1/testnet/subnets/apex")).res.status,
      404,
    );

    // The curated/sn-N slug and numeric forms still resolve.
    assert.equal((await get(env, "/api/v1/subnets/sn-1")).res.status, 200);
    assert.equal((await get(env, "/api/v1/subnets/7")).res.status, 200);
  });

  test("duplicate native_slug aliases are not routed by first artifact order", async () => {
    const env = createLocalArtifactEnv();
    // Several committed mainnet entries have native_slug="deprecated"; resolving
    // that alias would be ambiguous and artifact-order dependent, so it must stay
    // unavailable while canonical numeric routes continue to work.
    const ambiguous = await get(env, "/api/v1/subnets/deprecated");
    assert.equal(ambiguous.res.status, 404);

    for (const netuid of [3, 39, 81]) {
      const numeric = await get(env, `/api/v1/subnets/${netuid}/health/trends`);
      assert.equal(numeric.res.status, 200);
      assert.equal(numeric.body.data.netuid, netuid);
    }
  });

  test("local network exposes a client-side dev-mode setup pointer", async () => {
    const env = createLocalArtifactEnv();
    const info = await get(env, "/api/v1/local");
    assert.equal(info.res.status, 200);
    assert.equal(info.body.data.network, "local");
    assert.equal(info.body.data.mode, "client-side");
    assert.equal(info.body.data.rpc.ws, undefined);
    assert.equal(info.body.data.rpc.network_arg, "local");
    // Develop-before-mainnet quickstart (issue #354): real ordered steps + the
    // testnet/mainnet/lineage references, not just a ws:// URL.
    const steps = info.body.data.quickstart?.steps;
    assert.ok(Array.isArray(steps) && steps.length >= 4);
    assert.deepEqual(
      steps.map((s) => s.step),
      steps.map((_, i) => i + 1),
    );
    assert.ok(steps.every((s) => s.title && s.run && s.detail));
    assert.ok(steps.some((s) => /localnet\.sh/.test(s.run)));
    assert.ok(steps.some((s) => /btcli subnet create/.test(s.run)));
    assert.equal(info.body.data.reference.lineage, "/api/v1/lineage");
    assert.equal(
      info.body.data.reference.testnet_subnets,
      "/api/v1/testnet/subnets",
    );
    // Data routes under local stay 404 — nothing is hosted for a local chain.
    const data = await get(env, "/api/v1/local/subnets");
    assert.equal(data.res.status, 404);
  });

  test("mainnet-only dynamic routes 404 under a non-default network prefix, naming the network", async () => {
    const env = createLocalArtifactEnv();
    const semantic = await get(env, "/api/v1/testnet/search/semantic");
    assert.equal(semantic.res.status, 404);
    assert.equal(semantic.body.meta.network, "testnet");

    const leaderboards = await get(
      env,
      "/api/v1/testnet/registry/leaderboards",
    );
    assert.equal(leaderboards.res.status, 404);

    // store-backed health trend routes are mainnet-only too.
    const bulkTrends = await get(env, "/api/v1/testnet/health/trends");
    assert.equal(bulkTrends.res.status, 404);
    assert.equal(bulkTrends.body.meta.network, "testnet");

    const trends = await get(env, "/api/v1/testnet/subnets/7/health/trends");
    assert.equal(trends.res.status, 404);
    assert.equal(trends.body.meta.network, "testnet");

    // Cross-subnet compare composes the mainnet registry + economics + health,
    // so it is mainnet-only too.
    const compare = await get(env, "/api/v1/testnet/compare?netuids=1");
    assert.equal(compare.res.status, 404);
    assert.equal(compare.body.meta.network, "testnet");
  });

  test("store-backed live routes 404 under testnet with a mainnet-only message", async () => {
    const env = createLocalArtifactEnv();
    for (const path of [
      // NOTE: /blocks, /blocks/{ref} and /extrinsics used to be asserted here.
      // #8700 opened them once the decode lane began filling `chain_testnet`;
      // their testnet coverage lives in tests/chain-history-networks.test.ts.
      // NOTE: /blocks/summary and the projection-backed /chain/* analytics
      // used to be asserted here too. #9412 gave the projection LANES a
      // network dimension, so those cards exist for testnet and the routes
      // serve them; their coverage lives in tests/projection-networks.test.ts.
      // What is left below reads a tier that has no testnet twin at all.
      // Sudo-call feed reads the same mainnet-only extrinsics D1 tier (#4310/2.2).
      "/api/v1/testnet/sudo",
      // Same for the AdminUtils config-change feed (#4310/2.3).
      "/api/v1/testnet/governance/config-changes",
      // NOTE: /api/v1/testnet/sudo/key used to be asserted here, on the
      // grounds that "the live Sudo::Key RPC read is fixed to finney". That
      // was true of our code, not of the chain — testnet has its own sudo key
      // at the same storage address. #8700 pointed the read at the requested
      // network, so it now serves; its testnet coverage lives in
      // tests/live-chain-routes.test.ts alongside the other twelve.
      // The spec-version transition timeline reads the same mainnet-only
      // blocks D1 tier as /api/v1/blocks (#4316/3.1).
      "/api/v1/testnet/runtime",
      `/api/v1/testnet/accounts/${SS58}`,
      "/api/v1/testnet/subnets/7/metagraph",
      "/api/v1/testnet/subnets/7/hyperparameters",
      "/api/v1/testnet/subnets/7/validators",
      // Cross-subnet validator drill-in routes read the same mainnet-only
      // neurons D1 tier as /api/v1/validators — must not fall through to a
      // testnet R2 read either.
      `/api/v1/testnet/validators/${SS58}`,
      `/api/v1/testnet/validators/${SS58}/nominators`,
      `/api/v1/testnet/validators/${SS58}/history`,
      "/api/v1/testnet/subnets/7/events",
      "/api/v1/testnet/subnets/7/health",
      // store-backed per-subnet analytics: also mainnet-only, must not fall through
      // to a testnet R2 read that leaks the internal artifact key.
      "/api/v1/testnet/subnets/7/concentration",
      "/api/v1/testnet/subnets/7/concentration/history",
      // Idle-stake rollup (#6789) reads the same mainnet-only neurons D1 tier
      // as concentration/performance above.
      "/api/v1/testnet/subnets/7/idle-stake",
      "/api/v1/testnet/subnets/7/turnover",
      "/api/v1/testnet/subnets/7/stake-flow",
      // Rolling 24h alpha volume reads the same mainnet-only account_events
      // stream as stake-flow (#4339/8.1).
      "/api/v1/testnet/subnets/7/volume",
      "/api/v1/testnet/subnets/7/yield",
      `/api/v1/testnet/accounts/${SS58}/stake-flow`,
      `/api/v1/testnet/accounts/${SS58}/portfolio`,
      // Nominator-side position reconstruction (#5233) reads the same
      // mainnet-only neurons D1 tier as /portfolio above.
      `/api/v1/testnet/accounts/${SS58}/positions`,
      // Validator-side compare (#6325) reads the same mainnet-only neurons
      // D1 tier as /api/v1/validators/{hotkey} and /api/v1/compare above.
      `/api/v1/testnet/compare/validators?hotkeys=${SS58}`,
      "/api/v1/testnet/incidents",

      "/api/v1/testnet/rpc/usage",
      // The neurons-tier chain analytics ARE still mainnet-only -- they read
      // a store the decode lane does not produce, unlike their
      // projection-backed neighbours (#9412).
      //
      // /chain/serving and /chain/prometheus left this list in #11419, and
      // /chain/weights and /chain/weights/setters in #11418: all four gained a
      // projection lane, so testnet answers from its own card once that lane
      // has ticked. Their reader takes a network now, which is what made
      // un-gating safe -- see tests/chain-history-networks.test.ts, the gate
      // that required it. /chain/axon-removals stays: no lane yet.
      "/api/v1/testnet/chain/axon-removals",
      "/api/v1/testnet/chain/concentration",
      "/api/v1/testnet/chain/concentration",
      "/api/v1/testnet/chain/performance",
      "/api/v1/testnet/chain/idle-stake",
      "/api/v1/testnet/chain/identity-history",
      "/api/v1/testnet/chain/yield",
    ]) {
      const { res, body } = await get(env, path);
      assert.equal(res.status, 404, path);
      assert.equal(body.meta.network, "testnet", path);
      assert.match(body.error.message, /only available on mainnet/i, path);
    }
    // Partitioned registry routes stay available under testnet.
    const subnets = await get(env, "/api/v1/testnet/subnets");
    assert.equal(subnets.res.status, 200);
  });

  test("mainnet-only routes 404 under testnet for POST as well as GET", async () => {
    const env = createLocalArtifactEnv();
    for (const [method, path] of [
      ["GET", "/api/v1/testnet/graphql"],
      ["POST", "/api/v1/testnet/graphql"],
      ["POST", "/api/v1/testnet/ask"],
      // /blocks and /blocks/summary are both served on testnet now (#8700,
      // #9412), and /chain/weights joined them in #11418, so a genuinely
      // still-gated route carries the method-independence assertion.
      ["GET", "/api/v1/testnet/chain/axon-removals"],
    ]) {
      const { res, body } = await get(env, path, { method });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal(body.meta.network, "testnet", `${method} ${path}`);
      assert.match(
        body.error.message,
        /only available on mainnet/i,
        `${method} ${path}`,
      );
    }
  });

  test("non-mainnet-only POST under a network prefix still returns 405", async () => {
    const env = createLocalArtifactEnv();
    const { res, body } = await get(env, "/api/v1/testnet/subnets", {
      method: "POST",
    });
    assert.equal(res.status, 405);
    assert.equal(body.error.code, "method_not_allowed");
  });

  test("raw artifact: mainnet alias and testnet both serve their partitioned data", async () => {
    const env = createLocalArtifactEnv();
    const mainnet = await get(env, "/metagraph/mainnet/subnets.json");
    assert.equal(mainnet.res.status, 200);
    assert.ok(Array.isArray(mainnet.body.subnets));

    const testnet = await get(env, "/metagraph/testnet/subnets.json");
    assert.equal(testnet.res.status, 200);
    assert.equal(testnet.body.network, "test");
    // Distinct registries — testnet has its own (larger) subnet set.
    assert.notEqual(testnet.body.subnets.length, mainnet.body.subnets.length);
  });

  test("a real route segment that merely looks adjacent is never shadowed by the alias set", async () => {
    const env = createLocalArtifactEnv();
    // "subnets"/"providers"/"surfaces" are real routes, not network aliases.
    for (const route of [
      "/api/v1/subnets",
      "/api/v1/providers",
      "/api/v1/surfaces",
    ]) {
      const { res } = await get(env, route);
      assert.equal(res.status, 200, `${route} should be unaffected`);
    }
  });

  test("HEAD is honored and non-GET methods are rejected under a network prefix", async () => {
    const env = createLocalArtifactEnv();
    const head = await get(env, "/api/v1/mainnet/subnets", { method: "HEAD" });
    assert.equal(head.res.status, 200);
    const post = await get(env, "/api/v1/mainnet/subnets", { method: "POST" });
    assert.equal(post.res.status, 405);
  });
});
