// The UI route-coverage ratchet (#10300).
//
// The matcher is the whole check, and it is easy to write in a way that quietly
// reports success. Both failure modes below actually happened while building
// it: a mangled character class cleared eleven routes that were genuinely
// unrendered-adjacent, and an unescaped `.` would clear every feed route by
// matching any character. So the tests are about the matcher being WRONG in
// the specific ways that look right.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "vitest";
import {
  MAX_UNREFERENCED_ROUTES,
  publishedRoutes,
  replacedUiRoutes,
  routePattern,
  stripCodeComments,
  unreferencedRoutes,
  PROSE_ONLY_ROUTES,
} from "../scripts/validate-ui-route-coverage.ts";
import { repoRoot } from "../scripts/lib.ts";

describe("matching a route against UI source", () => {
  test("a {token} matches a template-literal segment, the UI's actual idiom", () => {
    const src = "const u = `/api/v1/subnets/${netuid}/profile`;";
    assert.ok(routePattern("/api/v1/subnets/{netuid}/profile").test(src));
  });

  test("and a function call inside the segment", () => {
    // `/api/v1/accounts/${ss58PathSegment(ss58)}/balance` is real code in
    // queries.ts. A character class that excluded parentheses reported this
    // route unrendered while it was referenced twice.
    const src =
      "await apiFetch(`/api/v1/accounts/${ss58PathSegment(ss58)}/balance`)";
    assert.ok(routePattern("/api/v1/accounts/{ss58}/balance").test(src));
  });

  test("a {token} does NOT match across a slash", () => {
    // Otherwise `/api/v1/chain/holders` would be cleared by any longer path
    // that happens to contain it, and the check would measure nothing.
    assert.ok(
      !routePattern("/api/v1/accounts/{ss58}/balance").test(
        "/api/v1/accounts/a/b/balance",
      ),
    );
  });

  test("a literal dot is ESCAPED, so it cannot match any character", () => {
    // Every feed route has one. Unescaped, `gaps_atom` would clear
    // `/api/v1/feeds/gaps.atom` and the exclusion would be doing nothing.
    const p = routePattern("/api/v1/feeds/gaps.atom");
    assert.ok(p.test("/api/v1/feeds/gaps.atom"));
    assert.ok(!p.test("/api/v1/feeds/gapsXatom"));
  });

  test("a route is not cleared by a longer path it is a prefix of", () => {
    // The near-miss of 2026-11-28: the per-subnet emission split route read
    // as rendered because the UI fetches its -history sibling.
    const src = "`/api/v1/subnets/${netuid}/emission-split-history`";
    assert.ok(
      !routePattern("/api/v1/subnets/{netuid}/emission-split").test(src),
    );
    assert.ok(
      routePattern("/api/v1/subnets/{netuid}/emission-split-history").test(src),
    );
    assert.ok(
      !routePattern("/api/v1/search").test('"/api/v1/search/semantic"'),
    );
    // A query string, a fragment, a quote and the end of the text all end a
    // path, so the forms the UI really writes still count.
    for (const text of [
      'apiFetch("/api/v1/search?q=x")',
      "`/api/v1/search#top`",
      "'/api/v1/search'",
      "/api/v1/search",
    ])
      assert.ok(routePattern("/api/v1/search").test(text), text);
  });

  test("the network-wide route is not cleared by its per-subnet twin", () => {
    // The near-miss #10300 documents, and the one my own first spot-check fell
    // for: six hits for `concentration/history`, all of them per-subnet.
    const src = "`/api/v1/subnets/${netuid}/concentration/history`";
    assert.ok(!routePattern("/api/v1/chain/concentration/history").test(src));
    assert.ok(
      routePattern("/api/v1/subnets/{netuid}/concentration/history").test(src),
    );
  });
});

describe("which routes are counted", () => {
  const oas = {
    paths: {
      "/api/v1/subnets": { get: {} },
      "/api/v1/feeds/gaps.atom": { get: {} },
      "/api/v1/{network}/subnets": { get: {} },
      "/api/v1/webhooks": { post: {} },
    },
  };

  test("feeds are excluded -- their consumer is external by design", () => {
    // Counting them measures the wrong thing: a feed reader renders them, not
    // our UI. Excluded by PREFIX so a new feed cannot silently raise the gap.
    assert.ok(!publishedRoutes(oas).includes("/api/v1/feeds/gaps.atom"));
  });

  test("network-prefixed testnet variants are excluded", () => {
    assert.ok(!publishedRoutes(oas).includes("/api/v1/{network}/subnets"));
  });

  test("non-GET routes are excluded", () => {
    assert.ok(!publishedRoutes(oas).includes("/api/v1/webhooks"));
  });

  test("what remains is the mainnet GET surface", () => {
    assert.deepEqual(publishedRoutes(oas), ["/api/v1/subnets"]);
  });
});

describe("the ratchet", () => {
  test("unrendered is the set with no reference anywhere", () => {
    const routes = ["/api/v1/a", "/api/v1/b"];
    assert.deepEqual(unreferencedRoutes(routes, "fetch('/api/v1/a')"), [
      "/api/v1/b",
    ]);
  });

  test("the ceiling is ZERO -- every published route is rendered (#10300)", () => {
    // It was 25, measured by running the check (the first value was 24,
    // arrived at by subtracting feeds from a total by hand, and wrong -- the
    // check caught its own author). #10300 closed the remaining gap, so this
    // stopped being a ratchet with slack in it and became a flat rule: a new
    // route that nothing renders fails CI.
    //
    // Asserted here as well as in the script so RAISING it is a visible test
    // change rather than a one-character edit. A ceiling that can drift up
    // quietly is not a ratchet.
    assert.equal(MAX_UNREFERENCED_ROUTES, 0);
  });

  test("an empty source means every route is unrendered, not zero", () => {
    // The direction that matters: a sweep that silently reads nothing must
    // report everything missing, not report success over an empty set.
    const routes = ["/api/v1/a", "/api/v1/b"];
    assert.deepEqual(unreferencedRoutes(routes, ""), routes);
  });

  test("the compatibility stake estimator requires a published and referenced runtime quote", () => {
    const legacy = "/api/v1/subnets/{netuid}/stake-quote";
    const replacement = "/api/v1/subnets/{netuid}/swap-quote";
    const routes = [legacy, replacement];
    assert.deepEqual(replacedUiRoutes(routes, [legacy]), [legacy]);
    assert.deepEqual(replacedUiRoutes(routes, routes), []);
    assert.deepEqual(replacedUiRoutes([legacy], [legacy]), []);
  });
});

describe("the named prose-only exemption (#10517)", () => {
  test("every exempt route is a real published route, spelled the same way", () => {
    // An entry with a typo, or one for a route that has since been withdrawn,
    // exempts nothing and reads as though it does -- the failure mode of every
    // allowlist. Checked against the published contract rather than a literal.
    const openapi = JSON.parse(
      readFileSync(
        path.join(repoRoot, "public/metagraph/openapi.json"),
        "utf8",
      ),
    ) as { paths: Record<string, Record<string, unknown>> };
    const published = new Set(publishedRoutes(openapi));
    for (const route of PROSE_ONLY_ROUTES) {
      assert.ok(
        published.has(route),
        `${route} is exempt but is not a published non-feed GET route -- ` +
          "delete the entry or fix the spelling",
      );
    }
  });

  test("the list stays SHORT, because it is a gap register and not an allowance", () => {
    // The ceiling's own note: an undifferentiated allowance is what let the
    // backlog reach 35 unnoticed. A named list has the opposite property only
    // while it is short enough to read, so this bounds it rather than trusting
    // that nobody appends.
    //
    // 3 -> 7 (#13163): the stake-v2 and basket serving slices publish four
    // routes whose producers land with the engine (alpha-dividends, locks,
    // chain/baskets, validators/{hotkey}/basket) -- rendering an empty
    // decline card would be building a surface for the checker. Each entry
    // still names its consumer path and the stale-entry check still forces
    // removal the moment one is rendered; the next route that is NOT
    // engine-gated must render instead of widening this.
    //
    // 7 -> 12 (#13164): the Gamma serving slice publishes five more routes
    // of exactly that engine-gated class (subnets/{netuid}/gamma and its
    // /history, chain/gamma, gamma/deposits, subnets/{netuid}/services) --
    // every table behind them is empty until the engine's Gamma capture
    // lands. Same discipline: the stale-entry check forces removal the
    // moment one is rendered, and a route that is NOT engine-gated must
    // render instead of widening this.
    //
    // 12 -> 14 (#13165): the Swap/AlphaAssets serving slice publishes two
    // more routes of the same engine-gated class (subnets/{netuid}/swap,
    // subnets/{netuid}/alpha-assets) -- both tables are empty until the
    // engine's balancer and alpha-assets captures land. Same discipline as
    // above.
    //
    // 14 -> 15 (#13165): the LimitOrders serving slice publishes one more
    // route of the same engine-gated class
    // (subnets/{netuid}/limit-orders) -- its table is empty until the
    // engine's order-book capture lands. Same discipline as above.
    //
    // 15 -> 17 (#13166): the coldkey-swap serving slice publishes two more
    // routes of the same engine-gated class
    // (accounts/pending-coldkey-swaps, accounts/{ss58}/coldkey-swap) --
    // every table behind them is empty until the engine's swap and lineage
    // captures land. Same discipline as above.
    //
    // 17 -> 19 (#13166): the proxies/multisigs serving slice publishes two
    // more routes of the same engine-gated class (accounts/{ss58}/proxies,
    // accounts/{ss58}/multisigs) -- both tables are empty until the engine's
    // Proxy/Multisig captures land. Same discipline as above.
    //
    // 19 -> 21 (MET-7365): no new gap. routePattern stopped matching a route
    // inside a longer path, which showed two routes the UI never consumed
    // (/search and subnets/{netuid}/burn) that were passing as the prefix of
    // routes it does. Written down rather than hidden; the emission split
    // routes that change added are rendered, not listed.
    //
    // 21 -> 13: the subnet page renders mechanisms, services, gamma (with its
    // history) and the pool (swap, alpha-assets), and /chain renders the
    // chain-wide gamma state and the gamma deposits. The ceiling follows the
    // list down, so a rendered route's slot cannot be reused by a new gap.
    //
    // 13 -> 15 (ADR 0029 phase 5): an account's relations and the chain's
    // admin actions. Both read tables that are empty until the migration that
    // derives them is applied and its fill has walked the chain core, so
    // rendering them now would render a decline card. The stale-entry check
    // forces removal the moment either is rendered.
    assert.ok(
      PROSE_ONLY_ROUTES.length <= 15,
      `${PROSE_ONLY_ROUTES.length} prose-only routes: past a handful this has ` +
        "become the allowlist MAX_UNREFERENCED_ROUTES refuses to be. Render one.",
    );
  });

  test("exempting a route does not exempt its siblings", () => {
    // /accounts/{ss58}/identity-history is exempt; the two rendered siblings
    // must not be swept along by a prefix or a loose match.
    assert.ok(!PROSE_ONLY_ROUTES.includes("/api/v1/chain/identity-history"));
    assert.ok(
      !PROSE_ONLY_ROUTES.includes("/api/v1/subnets/{netuid}/identity-history"),
    );
  });
});

// Prose is not a consumer, in a doc OR in a comment (#10517).
//
// `.mdx` and the ApiSourceFooter `paths` arrays were already out of the
// evidence. Comments were not, and a route named in one counted identically --
// found by writing the comment that kept `/api/v1/accounts/{ss58}/identity-history`
// green while the query beneath it was mutated away.
describe("stripCodeComments", () => {
  test("a route named only in a line comment is not a reference", () => {
    assert.doesNotMatch(
      stripCodeComments(
        `// TODO: render /api/v1/chain/burn one day\nconst x = 1;`,
      ),
      /chain\/burn/,
    );
  });

  test("a route in a BLOCK comment is not a reference either", () => {
    assert.doesNotMatch(
      stripCodeComments(
        `/**\n * Fetches /api/v1/chain/burn eventually.\n */\nconst x = 1;`,
      ),
      /chain\/burn/,
    );
  });

  test("A ROUTE IN A TEMPLATE LITERAL SURVIVES -- this is how they are built", () => {
    // The failure that would be silent and total. This codebase composes paths
    // as `` `/api/v1/accounts/${ss58}/events` ``, so a stripper that does not
    // know backticks deletes the references the check exists to find, and every
    // one of them then reads as a real gap.
    assert.match(
      stripCodeComments(
        "const p = `/api/v1/accounts/${ss58}/identity-history`;",
      ),
      /identity-history/,
    );
  });

  test("`https://` inside a string is not a comment, in any quote form", () => {
    for (const q of ['"', "'", "`"]) {
      assert.match(
        stripCodeComments(
          `const u = ${q}https://api.metagraph.sh/api/v1/networks${q};`,
        ),
        /api\.metagraph\.sh/,
        q,
      );
    }
  });

  test("an escaped quote does not end the string early", () => {
    assert.match(
      stripCodeComments('const s = "a \\" /api/v1/chain/burn";'),
      /chain\/burn/,
    );
  });

  test("code after a comment survives", () => {
    // Non-vacuity: the stripper must stop at the newline rather than eating the
    // rest of the file, which would make every route look unreferenced.
    assert.match(
      stripCodeComments(`// note\nconst p = "/api/v1/chain/burn";`),
      /chain\/burn/,
    );
  });
});
