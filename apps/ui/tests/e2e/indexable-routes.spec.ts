import { test, expect, type Page, type Request, type Response } from "@playwright/test";
import { gzipSync } from "node:zlib";

import { OG_CARD_VERSION } from "../../src/lib/metagraphed/og-card-limits";
import sharingIdentity from "../../public/logos/display/sharing-identity.json" with { type: "json" };
import { gotoThroughRestart } from "./server-restart.ts";
import { attachHtmlDiagnostics, startRuntimeDiagnostics } from "./native-runtime-diagnostics.ts";
import { HUB_COPY, HUB_DESCRIPTION_MAX, HUB_TITLE_MAX } from "../../src/lib/metagraphed/hub-copy";

// Retained PostHog hydration incidents affected subnet and validator details.
// Exercise their current shared renderers with a browser locale/timezone that
// differs from the server; a recovered React tree must not count as success.
for (const timezoneId of ["America/Phoenix", "Asia/Tokyo"]) {
  test.describe(`entity hydration in ${timezoneId}`, () => {
    test.use({ timezoneId, locale: "de-DE" });
    for (const [route, evidence] of [
      ["/subnets/19?tab=validators", "section#validators"],
      [
        "/validators/5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u?window=30d&sort=net_staked&limit=20&offset=0&coldkey=",
        "section#memberships",
      ],
      // Its renderer hydrates after the page does. Only the browser highlights
      // a code sample, so a highlighted one means that part is done.
      ["/docs/api-reference/subnets/subnets-by-network", "figure.shiki-themes"],
    ] as const) {
      test(`${route} retains its server-rendered entity without hydration recovery`, async ({
        page,
      }) => {
        const errors: string[] = [];
        const hydrationError = /hydration|server rendered|Minified React error #(418|419|423|425)/i;
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error" && hydrationError.test(message.text()))
            errors.push(message.text());
        });
        await gotoThroughRestart(page, route);
        await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
        await expect(page.locator("h1")).toBeVisible();
        await expect(page.locator(evidence).first()).toBeAttached();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        expect(errors).toEqual([]);
      });
    }
  });
}

// #11204: a URL we ask Google to index must ANSWER, and a URL we have retired
// must say so permanently.
//
// Measured against production on 2026-08-15, sampling the live sitemap: 33 of
// 113 sampled URLs answered 307, including every one of the 1,023 validator
// pages — 62% of the sitemap. Each redirected to itself plus a full dump of its
// default search params:
//
//   /validators/5E2LP…  307 -> /validators/5E2LP…?tab=subnets&window=30d&sort=…
//   /apis               307 -> /apis?q=&sort=&order=asc&limit=25&cursor=&page=1…
//
// Googlebot got the identical 307. The page it lands on canonicalizes back to
// the clean URL, so the crawler is handed a redirect whose destination points
// home again — the shape that fills the "Page with redirect" and "Alternate
// page with proper canonical tag" buckets and spends crawl budget doing it.
//
// The cause is TanStack Router materialising `.default()` values during
// `validateSearch` and rewriting the URL to match. `stripDefaultSearchParams`
// (lib/metagraphed/url-state.ts) exists for exactly this and had been applied
// to some routes and not others; nothing asserted which.
//
// These assert against the RAW HTTP RESPONSE with redirects disabled, because
// the status code IS the property under test. A normal `page.goto` follows the
// redirect and reports the 200 at the end of it, which is precisely how this
// stayed invisible.

/** Every path in server.ts's SITEMAP_STATIC_PATHS, plus one of each entity family. */
const MUST_BE_200 = [
  "/",
  "/subnets",
  "/apis",
  "/apis/providers",
  "/apis/endpoints",
  "/apis/schemas",
  "/chain",
  "/chain/economics",
  "/chain/blocks",
  "/chain/extrinsics",
  "/chain/events",
  "/chain/runtime",
  "/chain/runtime/602",
  "/health",
  "/contribute",
  "/about",
  "/validators",
  "/accounts",
  "/docs",
];

/**
 * Retired paths: permanent moves, every one documented as such in its route.
 *
 * `carries` is the piece of the Location header proving the destination kept
 * the section or filter the retired page WAS. A link to one category that
 * landed on the unfiltered registry would still be a 301 to the right pathname
 * and would still have lost the question. Asserted as a substring rather than
 * as a whole URL so the check does not also pin param order or a trailing
 * slash, neither of which is the property under test.
 */
const MUST_BE_301: ReadonlyArray<readonly [from: string, to: string, carries?: string]> = [
  ["/explorer", "/chain"],
  ["/graphql", "/docs/api-reference"],
  ["/graphql/explorer", "/docs/api-reference"],
  ["/blocks", "/chain/blocks"],
  ["/events", "/chain/events"],
  ["/extrinsics", "/chain/extrinsics"],
  ["/runtime", "/chain/runtime"],
  ["/schemas", "/apis/schemas"],
  ["/surfaces", "/apis"],
  ["/endpoints", "/apis/endpoints"],
  ["/providers", "/apis/providers"],
  ["/gaps", "/contribute"],
  ["/portfolio", "/accounts", "#account-lookup"],
  ["/sudo", "/chain", "#governance"],
  // #11625 merged /status into /health: the self-health verdict is its fourth
  // section, so the redirect lands on that section rather than the top.
  ["/status", "/health", "#self-health"],
  ["/admin-changes", "/chain", "#governance"],
  ["/tools/ss58", "/accounts"],
  // #11613 folded five more routes into the rebuilt /subnets index. Each one
  // ranked, faceted or grouped subnets, which is what that page now does in
  // sections and filters — so they are retired the same way every other
  // consolidation above was, and asserted here for the same reason: the status
  // code IS the property, and a 307 would leave the old URL in the index.
  ["/revenue", "/subnets", "#revenue"],
  ["/leaderboards", "/subnets", "#rankings"],
  ["/subnets/category", "/subnets", "#domains"],
  ["/subnets/category/inference", "/subnets", "domain=inference"],
  ["/subnets/with-api", "/subnets", "api=true"],
  // #11619 folded these chain tabs into the rebuilt /chain. Each one was a
  // reading OF the chain that the page now draws as a section, so each keeps
  // its inbound links by landing on that section rather than on the top of a
  // six-section page with the question dropped.
  ["/chain/analytics", "/chain", "#stake-flow"],
  ["/chain/emissions", "/chain", "#emission"],
  ["/chain/governance", "/chain", "#governance"],
];

test("a populated watchlist links to a read-only account lookup", async ({ page }) => {
  const address = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
  await page.addInitScript((account) => {
    localStorage.setItem(
      "metagraphed:watchlist:account",
      JSON.stringify({ version: 2, ids: [account] }),
    );
  }, address);
  await gotoThroughRestart(page, "/settings#wallet");
  await expect(page.getByRole("group", { name: "Saved items" })).toBeVisible();
  await page.getByRole("link", { name: "Look up an account", exact: true }).click();

  await expect(page).toHaveURL(/\/accounts#account-lookup$/);
  const lookup = page.getByRole("search", { name: "Account lookup" });
  await lookup.getByLabel("Look up an account by address").fill(address);
  await lookup.getByRole("button", { name: "Look up", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/accounts/${address}$`));
});

for (const route of ["/", "/graphql/explorer"]) {
  test(`retired GraphiQL editor is absent from the cold ${route} visit graph`, async ({ page }) => {
    const assets: Response[] = [];
    const captureAsset = (response: Response) => {
      if (/\.(?:js|css)(?:[?#]|$)/.test(response.url())) assets.push(response);
    };
    page.on("response", captureAsset);
    try {
      await gotoThroughRestart(page, route);
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      if (route !== "/") expect(new URL(page.url()).pathname).toBe("/docs/api-reference");
      await expect(page.locator("h1")).toBeVisible();
      await page.waitForLoadState("networkidle");
    } finally {
      // Freeze the observed visit before reading bodies. The response listener
      // must not start unobserved work after Promise.all takes its snapshot.
      page.off("response", captureAsset);
    }
    const loaded = await Promise.all(
      assets.map(async (response) => {
        const body = await response.body();
        return {
          url: new URL(response.url()).pathname,
          bytes: body.byteLength,
          gzipBytes: gzipSync(body).byteLength,
          editor: /graphiql-container|graphiql:editorFlex|GraphiQLProvider|CodeMirror-lint/.test(
            body.toString("utf8"),
          ),
        };
      }),
    );
    expect(loaded.length).toBeGreaterThan(0);
    expect(
      loaded.filter((asset) => asset.editor || /graphiql|codemirror/i.test(asset.url)),
    ).toEqual([]);
    console.log(
      "GRAPHQL_RETIRED_ASSET_FIXTURE",
      JSON.stringify({
        route,
        destination: new URL(page.url()).pathname,
        assets: loaded.length,
        bytes: loaded.reduce((sum, asset) => sum + asset.bytes, 0),
        gzipBytes: loaded.reduce((sum, asset) => sum + asset.gzipBytes, 0),
        editorAssets: 0,
      }),
    );
  });
}

test.describe("#11204 indexable routes answer, retired routes redirect permanently", () => {
  for (const path of MUST_BE_200) {
    test(`${path} answers 200 with no redirect hop`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(
        response.status(),
        `${path} must not redirect — it is a URL the sitemap asks Google to index. ` +
          `Got ${response.status()} -> ${response.headers()["location"] ?? "(no location)"}. ` +
          `A route whose validateSearch schema uses .default() needs ` +
          `search: { middlewares: [stripDefaultSearchParams(schema)] }.`,
      ).toBe(200);
    });
  }

  for (const [from, to, carries] of MUST_BE_301) {
    test(`${from} is a permanent redirect to ${to}${carries ?? ""}`, async ({ request }) => {
      const response = await request.get(from, { maxRedirects: 0 });
      // 301, not the framework's 307 default: these routes are retired, and a
      // temporary redirect tells a search engine to keep the old URL and keep
      // re-checking it instead of moving the signals to the new page.
      expect(response.status(), `${from} should be 301 (permanent)`).toBe(301);
      const location = response.headers()["location"] ?? "";
      expect(new URL(location, "http://localhost").pathname).toBe(to);
      if (carries) {
        expect(
          location,
          `${from} redirects to the right page but drops the ${carries} it was retired into`,
        ).toContain(carries);
      }
    });
  }

  // ONE HOP, and the table above cannot prove it on its own (#11619).
  //
  // Every row asserts the first response. A destination that is ITSELF retired
  // still passes every one of them: the status is 301, the pathname is what the
  // row named, and the fragment is carried — the reader just arrives one hop
  // later than the row claims. That is not hypothetical. /runtime, /sudo and
  // /admin-changes each pointed at a /chain tab that #11619 retired, so leaving
  // them alone would have built exactly that chain, and each hop bleeds a
  // little of what the 301 exists to pass on. Google gives up after five.
  //
  // Derived from MUST_BE_301 rather than listed, so a retirement pointed at a
  // redirect fails the moment it is added instead of when someone re-reads the
  // table.
  for (const to of [...new Set(MUST_BE_301.map(([, destination]) => destination))]) {
    test(`${to} is a destination, not another hop`, async ({ request }) => {
      const response = await request.get(to, { maxRedirects: 0 });
      expect(
        response.status(),
        `${to} is the target of a retired route but answers ` +
          `${response.status()} -> ${response.headers()["location"] ?? "(no location)"}. ` +
          `Repoint every route that names it at the page that actually renders.`,
      ).toBe(200);
    });
  }
});

// #11261: what the docs <head> says, against the raw response.
//
// Two separate budgets that were both wrong. The 290 generated API-reference
// pages shipped `content=""` — an EMPTY description, worse than none, on 83% of
// the docs (#11258). The 25 hand-written pages ran the other way, to 256
// characters, because their frontmatter `description` is also the visible
// subtitle and was written as prose.
//
// Both are bounded in the head now, and NEITHER changes what the page shows.
const DOCS_META_MAX = 160;

test.describe("#11258 docs pages describe themselves, within budget", () => {
  const PAGES = [
    "/docs",
    "/docs/feeds",
    "/docs/mcp",
    "/docs/economics",
    "/docs/api-reference/subnets/domains",
    "/docs/api-reference/blocks/block-detail-by-network",
  ];

  for (const path of PAGES) {
    test(`${path} has a non-empty description inside the budget`, async ({ request }) => {
      const html = await (await request.get(path)).text();
      const raw = /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? null;
      expect(raw, `${path} emits no description meta tag at all`).not.toBeNull();
      // Entities inflate the raw attribute (&#x27; is 6 characters for one
      // apostrophe), so measure the decoded value — measuring the raw string
      // reports a page as over budget when it is not.
      const decoded = raw!
        .replace(/&#x27;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"');
      expect(decoded.length, `${path} description is empty`).toBeGreaterThan(0);
      expect(decoded.length, `${path}: ${decoded.length} chars`).toBeLessThanOrEqual(DOCS_META_MAX);
      // Markdown renders literally in a meta tag.
      expect(decoded, `${path} carries markdown`).not.toContain("`");
    });
  }

  test("bounding the head does not truncate what the page shows", async ({ request }) => {
    // /docs/feeds carries the longest hand-written description (256 chars). The
    // subtitle under the H1 must still be all of it.
    const html = await (await request.get("/docs/feeds")).text();
    const subtitle = /<h1[^>]*>[\s\S]*?<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
    const text = subtitle.replace(/<[^>]+>/g, "");
    expect(text.length).toBeGreaterThan(DOCS_META_MAX);
    expect(text).toContain("no API key");
  });
});

test.describe("#11266 the weekly digests are reachable at all", () => {
  // 161 digest pages shipped in #8705 and were reachable from NOTHING: absent
  // from sitemap.xml, and /news itself had no inbound link anywhere on the site
  // (measured against production — 0 links from /, /subnets, /subnets/38,
  // /docs, /about). /news linked its own 160 children, so the whole subtree
  // hung off a page a crawler could not find. Their own route comment calls
  // them "the pages the issue expects search and social to land on".

  test("sitemap.xml lists the digests", async ({ request }) => {
    const xml = await (await request.get("/sitemap.xml")).text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
    const news = locs.filter((u) => new URL(u).pathname.startsWith("/news"));
    expect(news.length, "no /news URLs in the sitemap").toBeGreaterThan(100);
    expect(news, "the /news index itself must be listed").toContain("https://metagraph.sh/news");
    // A sitemap that lists a URL twice is a sitemap the crawler distrusts.
    expect(new Set(locs).size).toBe(locs.length);
  });

  test("every page links /news, so the subtree is not sitemap-only", async ({ request }) => {
    // Sitemap-only is the textbook profile for "Crawled – currently not
    // indexed": discoverable, but with nothing saying it matters.
    for (const path of ["/", "/subnets", "/docs"]) {
      const html = await (await request.get(path)).text();
      expect(html, `${path} does not link /news`).toContain('href="/news"');
    }
  });

  test("a digest the sitemap lists actually answers", async ({ request }) => {
    const xml = await (await request.get("/sitemap.xml")).text();
    const digest = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
      .map((m) => new URL(m[1]!).pathname)
      .find((p) => /^\/news\/sn\d+\//.test(p));
    expect(digest, "the sitemap lists no per-week digest").toBeTruthy();
    const response = await request.get(digest!, { maxRedirects: 0 });
    expect(response.status(), `${digest} is in the sitemap but does not answer 200`).toBe(200);
  });
});

test.describe("#11279 the digests are typed, and say what week they cover", () => {
  test("a digest emits an Article whose temporalCoverage matches its own text", async ({
    request,
  }) => {
    const html = await (await request.get("/news/sn38/2026-w25")).text();
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map(
      (m) => JSON.parse(m[1]!) as Record<string, unknown>,
    );
    const article = blocks.find((b) => b["@type"] === "Article");
    expect(article, "no Article node on a digest page").toBeTruthy();
    expect(article!.temporalCoverage).toBe("2026-06-15/2026-06-21");
    // The structured data must agree with what the reader can see, which is the
    // rule every builder in json-ld.ts ships under.
    expect(html).toContain("15–21 June 2026");
  });

  test("the archive index is an Article with no week to claim", async ({ request }) => {
    const html = await (await request.get("/news")).text();
    const article = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
      .map((m) => JSON.parse(m[1]!) as Record<string, unknown>)
      .find((b) => b["@type"] === "Article");
    expect(article).toBeTruthy();
    expect(article).not.toHaveProperty("temporalCoverage");
  });
});

test.describe("#11294 the markdown twin is reachable, and a stale one 404s", () => {
  // 634 prose pages compile a clean `_markdown` export (source.config.ts's
  // remarkLLMs plugin, declared once for both collections). /docs/raw/* served
  // it and nothing pointed at it; /news had no such route at all; and an
  // unknown path answered 500, because `throw notFound()` has no boundary in a
  // server route handler.
  //
  // These assert the raw HTTP response, because the status and the headers ARE
  // the property under test.

  for (const [html, raw] of [
    ["/docs/mcp", "/docs/raw/mcp"],
    ["/docs", "/docs/raw"],
    ["/news/sn38/2026-w25", "/news/raw/sn38/2026-w25"],
    ["/news", "/news/raw"],
  ] as const) {
    test(`${html} links and serves ${raw}`, async ({ request }) => {
      const page = await request.get(html);
      expect(page.status()).toBe(200);
      expect(await page.text(), `${html} does not advertise its markdown twin`).toContain(
        `href="https://metagraph.sh${raw}"`,
      );

      const markdown = await request.get(raw, { maxRedirects: 0 });
      expect(markdown.status(), `${raw} does not answer`).toBe(200);
      expect(markdown.headers()["content-type"]).toContain("text/markdown");
      // The HTML page is the canonical, sitemapped copy; two indexable copies
      // of one page is the duplicate-content bet #11204 records losing.
      expect(markdown.headers()["x-robots-tag"]).toContain("noindex");
      expect((await markdown.text()).length, `${raw} is empty`).toBeGreaterThan(0);
    });
  }

  for (const path of ["/docs/raw/index", "/docs/raw/does-not-exist", "/news/raw/sn0/1999-w01"]) {
    test(`${path} is a 404, not a 500`, async ({ request }) => {
      const response = await request.get(path, { maxRedirects: 0 });
      // A 5xx tells Googlebot the host is unhealthy and it backs off crawling
      // ALL of it; it tells an agent to retry. 404 is true and terminal.
      expect(response.status(), `${path} answered ${response.status()}`).toBe(404);
    });
  }

  for (const [path, mustContain] of [
    ["/docs/llms.txt", "/docs/raw/"],
    ["/news/llms.txt", "/news/raw/"],
  ] as const) {
    test(`${path} indexes its section and states the twin rule`, async ({ request }) => {
      const response = await request.get(path);
      expect(response.status()).toBe(200);
      const body = await response.text();
      expect(body).toContain(mustContain);
      // Absolute links only: a machine fetching a text file has no base to
      // resolve "/docs/feeds" against.
      expect(body, `${path} still carries site-relative links`).not.toMatch(/\]\(\/(docs|news)/);
      expect(body.split("\n").filter((l) => l.includes("](http")).length).toBeGreaterThan(5);
    });
  }
});

test.describe("#11613 the retired facets do not shadow the subnet detail route", () => {
  // /subnets/with-api and /subnets/category/$slug were pages until #11613 and
  // are redirects now, but they are still STATIC and PARAM segments declared
  // beside /subnets/$netuid. Precedence is the thing that must not move: if it
  // ever flipped, every one of the 129 detail pages would answer 301 to the
  // index instead of rendering.
  //
  // netuid 1, not 64: the e2e stub's fixture carries subnet 1 and not 64, so
  // asserting on 64 would test the fixture rather than the routing.
  test("a netuid is served by the detail route, not by a retired facet", async ({ request }) => {
    // The positive control first: without it, "did not answer 301" would also
    // be true of a route that stopped answering at all.
    const real = await request.get("/subnets/1", { maxRedirects: 0 });
    expect(real.status(), "/subnets/1 no longer renders — a facet segment is shadowing it").toBe(
      200,
    );

    // An unknown netuid must reach the detail route's own not-found rather
    // than being swallowed by a facet redirect, which is what a precedence
    // flip would look like from outside.
    const unknown = await request.get("/subnets/999999", { maxRedirects: 0 });
    expect(
      unknown.status(),
      "an unknown netuid was answered by a retired facet's redirect",
    ).not.toBe(301);
  });
});

test.describe("#11283 every breadcrumb link goes somewhere", () => {
  // buildCrumbs (components/metagraphed/breadcrumb-nav.ts) makes a link out of
  // EVERY path segment, so a page at /a/b/c offers /a and /a/b whether or not
  // those are routes. Measured against production: 129 of 162 intermediate
  // prefixes answered 404 — 124 /news/sn{n} folders, /docs/protocol,
  // /docs/playbooks, /graphql, /tools, /design. The JSON-LD BreadcrumbList
  // linked them too, which is a claim Google validates.
  //
  // The property is general, so the test is: derive the prefixes from the
  // sitemap rather than listing them, and a new nested route cannot reintroduce
  // the hole without failing here.

  test("no intermediate path segment is a dead link", async ({ request }) => {
    const xml = await (await request.get("/sitemap.xml")).text();
    const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
    expect(paths.length).toBeGreaterThan(100);

    const prefixes = new Set<string>();
    for (const path of paths) {
      const parts = path.split("/").filter(Boolean);
      let acc = "";
      // Every ancestor, not the page itself.
      for (let i = 0; i < parts.length - 1; i++) {
        acc += `/${parts[i]}`;
        prefixes.add(acc);
      }
    }
    // Container segments that have children but are in no sitemap entry.
    for (const p of ["/graphql", "/tools", "/design"]) prefixes.add(p);

    const dead: string[] = [];
    for (const prefix of [...prefixes].sort()) {
      const response = await request.get(prefix, { maxRedirects: 0 });
      // 200 (it is a page) or 301 (a container that sends you to the content).
      if (response.status() !== 200 && response.status() !== 301) {
        dead.push(`${response.status()} ${prefix}`);
      }
    }
    expect(dead, `breadcrumbs link ${dead.length} dead paths`).toStrictEqual([]);
  });
});

test.describe("#11320 the hub pages compete for the category queries", () => {
  // Measured against production 2026-08-15, before this shipped:
  //
  //   /subnets     "Subnets — Metagraphed"      21 chars, 1 H2
  //   /validators  "Validators — Metagraphed"   24 chars, 0 H2s
  //   /apis        "API catalog — Metagraphed"  25 chars, 1 H2
  //
  // Eight sites rank for "bittensor subnets list" — taostats, bittensor.ai,
  // CoinGecko, TaoMarketCap, SubnetRadar and more — and we were on none of
  // them, while /subnets/38 (tuned in #11230) ranks 4–8 when it appears. The
  // detail pages were fixed; the hubs pointing at them never were.
  //
  // The subjects are HUB_COPY's own keys, not a list written here: a hub added
  // without an entry fails, an entry added without a route fails. Every gate in
  // this repo that listed its own subjects has since gone blind to something
  // (#11288's ALLOW_GENERIC, #11234's tag list).
  const HUB_PATHS = Object.keys(HUB_COPY) as Array<keyof typeof HUB_COPY>;

  /**
   * Entities inflate a raw attribute — `&amp;` is five characters for one
   * ampersand — so a compliant 56-character title measures 60 unless decoded.
   * This exact mistake reported a 149-char description as 164 in #11259.
   */
  const decode = (value: string) =>
    value
      .replace(/&amp;/g, "&")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");

  for (const path of HUB_PATHS) {
    test(`${path} emits the copy HUB_COPY defines`, async ({ request }) => {
      const html = await (await request.get(path)).text();
      const title = decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
      const description = decode(
        /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "",
      );

      // The rendered page must carry the module's strings, not a copy that
      // drifted from them — which is the whole reason HUB_COPY exists.
      expect(title, `${path} title`).toBe(HUB_COPY[path].title);
      expect(description, `${path} description`).toBe(HUB_COPY[path].description);
    });

    test(`${path} stays inside Google's truncation`, async ({ request }) => {
      const html = await (await request.get(path)).text();
      const title = decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
      const description = decode(
        /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "",
      );
      expect(title.length, `${path}: "${title}"`).toBeLessThanOrEqual(HUB_TITLE_MAX);
      expect(description.length, `${path}: ${description.length} chars`).toBeLessThanOrEqual(
        HUB_DESCRIPTION_MAX,
      );
    });

    test(`${path} does not lead with the brand`, async ({ request }) => {
      // A brand search for this project returns the Bittensor SDK's own
      // bt.metagraph docs and not us, so the front of the tag has to earn the
      // click on terms. Brand rides at the end.
      const html = await (await request.get(path)).text();
      const title = decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
      expect(title.startsWith("Metagraphed")).toBe(false);
      expect(title).toContain("Bittensor");
    });

    test(`${path} has the headings a scannable page needs`, async ({ request }) => {
      // A hub that is a bare table answers no informational question. The H2s
      // come from HubSections, so this fails if the explanation is dropped or
      // rendered as <span> — which is exactly what /validators was doing with
      // ten metric definitions already written.
      const html = await (await request.get(path)).text();
      const headings = [...html.matchAll(/<h2[^>]*>/g)].length;
      expect(headings, `${path} renders ${headings} H2s`).toBeGreaterThanOrEqual(3);
    });
  }

  test("the subnet title names the groups and states no count", async ({ request }) => {
    // The chain raised its subnet limit past 128, so a count in the title goes
    // stale when a subnet registers and disagrees with the rows the page lists.
    const html = await (await request.get("/subnets")).text();
    const title = decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
    expect(title).toContain("application subnets + root");
    expect(title).not.toMatch(/\b1[23]\d\b/);
  });
});

test.describe("#11315 the hubs stay within a payload ratchet", () => {
  // Measured against production 2026-08-15, and the first number was a trap
  // worth recording: `curl | wc -c` reports the UNCOMPRESSED document, and
  // these pages ship brotli at roughly 8:1.
  //
  //   page          uncompressed    on the wire
  //   /validators      1,297 KB        164 KB
  //   /apis              690 KB         82 KB
  //   /subnets           513 KB         68 KB
  //   /                   99 KB         24 KB
  //
  // So the cost is not bandwidth — it is main-thread work. /validators renders
  // 50 rows and dehydrates 1,447, and that JSON is decompressed, parsed and
  // deserialised on whatever phone loaded the page.
  //
  // This is a RATCHET, not a target: each ceiling sits just above what that
  // page renders today, so a regression fails while a page that gets lighter
  // simply passes with room to spare. Lower a number when a page shrinks;
  // never raise one to admit a regression.
  //
  // Per page, not one global ceiling, and that distinction was earned: a single
  // number large enough for /apis/endpoints (4,948 KB in production, the worst
  // page on the site and one this epic had not sampled) would let every other
  // hub quadruple without failing.
  //
  // Measured against the e2e stub, which is what CI runs. Production is larger
  // against both the deterministic fixture build and a production-form local
  // crawl. The ratchet catches a code change that inflates the document; it is
  // deliberately above current output so ordinary data drift has headroom.
  const MAX_HTML_KIB: Record<keyof typeof HUB_COPY, number> = {
    // #11618 lowered this from 130. The rebuilt landing page reads three
    // fields of an economics row, so it asks for three -- the full response is
    // 129 rows of ~45 fields and was 176 KB of inlined dehydration. It also
    // stopped fetching the registry list for a name it already had.
    "/": 70,
    // #11612 lowered this from 560. Dropping `github_commits_weekly` (52
    // weekly objects per subnet, 74 KB of the 331 KB this page inlined as SSR
    // dehydration) and `github_languages` from the list rows took the document
    // from 555 to 479 KiB. Nothing rendered either field.
    // #11616 lowered this from 490: a DataTable no longer renders a disclosure
    // chevron on a row that has nothing to expand, and the chevron it does
    // render is drawn in CSS rather than an inline SVG per row. 479 -> 418.
    "/subnets": 430,
    // #11761 stores the operator directory as field-name-free tuples and
    // reconstructs its readable row model after hydration. The deterministic
    // document fell from 466 to 231 KiB while retaining all validator links.
    "/validators": 245,
    "/apis": 100,
    "/apis/providers": 400,
    // The rebuilt endpoint view requests bounded rows instead of dehydrating
    // the entire catalog: 4,948 KiB in the old production page -> ~58 KiB.
    "/apis/endpoints": 100,
    "/apis/schemas": 100,
    // 100 -> 101: each two-series rail row prints its second value beside the
    // first (#13743), one short span per row across /chain's rails.
    "/chain": 101,
  };

  for (const path of Object.keys(HUB_COPY) as Array<keyof typeof HUB_COPY>) {
    test(`${path} stays under the HTML ratchet`, async ({ request }, testInfo) => {
      const response = await request.get(path);
      const html = await response.text();
      if (path === "/" || path === "/subnets") {
        await attachHtmlDiagnostics(testInfo, response.url(), path, html);
        expect(
          [...html.matchAll(/\sid="main-content"(?=[\s>])/g)],
          `${path} must render one route shell, without an inlined pending-shell duplicate`,
        ).toHaveLength(1);
        expect(
          [...html.matchAll(/\saria-label="Open menu"(?=[\s>])/g)],
          `${path} must expose one menu control in the raw server response`,
        ).toHaveLength(1);
      }
      const kib = Math.round(Buffer.byteLength(html, "utf8") / 1024);
      expect(
        kib,
        `${path} renders ${kib} KiB of HTML against a ceiling of ${MAX_HTML_KIB[path]} KiB. ` +
          `This is a ratchet — lower it when a page gets lighter, never raise it ` +
          `to admit a regression.`,
      ).toBeLessThanOrEqual(MAX_HTML_KIB[path]);
    });
  }

  test("the validators hub keeps its internal links while shedding payload", async ({
    request,
  }) => {
    // The one thing this workstream must not trade away. #11231 found 99 of 129
    // subnet pages with no inbound link anywhere on the site; paginating or
    // virtualising away anchors to save bytes would reintroduce exactly that,
    // and it is the most expensive regression available here.
    const html = await (await request.get("/validators")).text();
    const links = new Set([...html.matchAll(/href="\/validators\/([^"?#]+)"/g)].map((m) => m[1]));
    expect(links.size, "the hub stopped linking validator pages").toBeGreaterThanOrEqual(50);
  });

  test("the directory dehydrates rows without the per-subnet breakdown", async ({ request }) => {
    // `subnets` is 66% of every API row (1,090 of 1,641 bytes) and neither
    // consumer of this cache key reads it — the heatmap that does uses
    // limit: 15, a different key. Dropping it during normalization keeps it out
    // of the react-query cache and therefore out of the SSR dehydration.
    const html = await (await request.get("/validators")).text();
    const inline = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]!)
      .sort((a, b) => b.length - a.length)[0]!;
    // Fields that exist ONLY inside subnets[].
    expect(inline, "the per-subnet breakdown is back in the dehydration").not.toContain(
      "stake_alpha",
    );
    expect(inline).not.toContain("emission_alpha");
    // The query cache now stores the grouped operator result itself, not the
    // larger intermediate validator records the component used to group.
    expect(inline).not.toContain("coldkey_identity");
    expect(inline).not.toContain("latest_block_number");
    expect(inline).toContain("hotkey_count");
    expect(inline).toContain("validator-operator-directory");
    expect(inline).not.toContain("totalStakeTao");
    expect(inline).not.toContain("apyEstimate");
  });
});

test.describe("sitewide payload and entry-bundle ratchets", () => {
  const ROUTE_FAMILY_HTML_KIB = {
    // 150 -> 152: seroval 1.7 (security bump) serializes the dehydrated query
    // cache ~1 KiB larger on the heaviest subnet route. Measured 151 KiB in CI;
    // one spare KiB absorbs rounding on the boundary, nothing more.
    // 152 -> 153: the weight-delegates evidence section (SubtensorModule
    // MechWeightDelegate) is new rendered information, not a regression: its
    // server markup is one section head and a source note (~0.5 KiB); its rows
    // load only near the viewport and are never dehydrated.
    // 153 -> 154: the weight-similarity evidence section (#9391) is new
    // rendered information of the same shape: one section head and a source
    // note in the server markup, its pairs loaded near the viewport only.
    // 154 -> 155: the validators footnote links the subnet's weights page, one
    // more link beside the metagraph and holders ones; nothing is dehydrated.
    "/subnets/19": 155,
    "/validators/5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u": 190,
    "/accounts/5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9": 100,
    "/providers/lium": 80,
    "/blocks/8713384": 90,
    "/extrinsics/0x986f1f7da3d93882e8c19bbe3b303ef8ba5454062272446598d17aa599ca4428": 90,
    "/docs": 240,
    "/docs/mcp": 270,
    // 430 -> 431: the reference's navigation lists one more operation, several
    // accounts' balances at one block (#14604). That is one more link in the
    // sidebar of every reference page, rendered information and not a
    // regression; nothing more is dehydrated. Measured 431 KiB in CI.
    // 431 -> 432: the same navigation lists a subnet's miner collateral (#14616).
    // Measured 432 KiB in CI.
    // 432 -> 433: the same navigation lists a subnet's weight commits (#14618).
    // Measured 433 KiB in CI.
    "/docs/api-reference/subnets/subnets-by-network": 433,
    "/news": 540,
    "/news/sn19/2026-w17": 340,
  } as const;

  for (const [path, ceiling] of Object.entries(ROUTE_FAMILY_HTML_KIB)) {
    test(`${path} stays under its route-family HTML ratchet`, async ({ request }) => {
      const html = await (await request.get(path)).text();
      const kib = Math.round(Buffer.byteLength(html, "utf8") / 1024);
      expect(
        kib,
        `${path} renders ${kib} KiB against a ${ceiling} KiB route-family ceiling. ` +
          `Preserve the rendered information, then narrow the query, dehydration, or markup.`,
      ).toBeLessThanOrEqual(ceiling);
    });
  }

  test("the global client entry stays split from route data and Zod", async ({ request }) => {
    const html = await (await request.get("/")).text();
    const entryPath = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
    expect(entryPath, "the page emitted no module entry script").toBeTruthy();
    const entry = await (await request.get(entryPath!)).body();
    const rawKib = Math.round(entry.byteLength / 1024);
    const gzipKib = Math.round(gzipSync(entry).byteLength / 1024);
    // 740 -> 741: the entry stood at 758.23 kB (740.46 KiB, rounding to 740)
    // on #13627's build and 758.28 kB on the EVM transactions build: about 50
    // bytes carried the rounded figure past the old ceiling.
    // 741 -> 742: a route's definition (its params, search schema and head)
    // loads with the entry by design, and /subnets/$netuid/metagraph is one
    // more. Its role list is a module of its own so the metagraph logic stays
    // in the page's split chunk; the definition alone carried the figure over.
    // 742 -> 743: the entry stood at 759.68 kB (741.88 KiB) on #13660's build,
    // and /subnets/$netuid/registrations' definition is one more.
    // 743 -> 744: the entry stood at 760.94 kB (743.10 KiB) on #13661's build,
    // and /subnets/$netuid/holders' definition is one more.
    // 744 -> 745: /subnets/$netuid/weights' route definition is one more.
    // 745 -> 747: the entry measured 747 KiB on #13666's build: the
    // /subnets/$netuid/statistics route definition and its query keys.
    // 747 -> 748: /subnets/$netuid/distribution' route definition is one more.
    // 748 -> 749: /subnets/$netuid/chart's route definition is one more.
    // 749 -> 754: the chart menu (CSV, image, fullscreen) on every line,
    // stacked and candle chart. The ui-kit ships as one module the shell
    // already loads, and the Radix popover it opens was already in the entry,
    // so the growth is the menu and its export code alone: 4.4 kB minified
    // (chart-export 2.9 kB, chart-menu 1.7 kB), measured on this build.
    // 754 -> 758: the treemap and its squarified layout, behind the /subnets
    // market map. It ships in the same one ui-kit module; the entry measured
    // 758 KiB on #13733's build.
    // 758 -> 761: the heatmap behind the /subnets price moves, in the same
    // ui-kit module. Estimated, not measured: it grows the unminified ui-kit
    // bundle by 6.1 kB, against the treemap's 9.6 kB for 4 KiB here.
    // 761 -> 762: the rails print and name their second value (#13743), in the
    // same ui-kit module; the entry measured 762 KiB on that build.
    // 762 -> 763: formatSignedPct in the entry's format module (#13749), about
    // 0.4 kB. Estimated, not measured: alone on a base without #13743 it
    // measured 762 KiB, so with the rails it may cross the next KiB.
    // 763 -> 767: seroval 1.8.1 -> 1.9.1 (#13721), the serializer every
    // hydrated route ships, whose 1.8.4 hardens the deserializer's RegExp
    // validation; the entry measured 767 KiB on that build, gzip within 246.
    // 767 -> 762: the hub pages' prose left the entry (8.4 KiB, 3.2 gzipped).
    // Route heads import the hub titles, and the paragraphs came with them.
    // Still 762: the runtime timeline (#14439) adds 1.9 KiB, the definitions of
    // its three routes and its links in the shell, and 34 glossary terms that
    // no page wrote any more left with 3.7. The entry stood at 761.8 before.
    // 762 -> 782: dependency updates, 20.2 kB on one build against its base
    // (761.8 KiB before, 781.5 after).
    // Radix 1.3 is 12.6 kB of it, net of the aria-hidden package it replaces:
    // fumadocs-ui 16.20 requires it, so an older copy here would ship beside
    // it. Then seroval 1.9.4 (3.7 kB, four security fixes), tailwind-merge
    // 3.7 (2.6 kB, Tailwind 4.3's classes) and sonner 2.0.8 (1.1 kB). React
    // stays on 19.2: 19.3 adds 29 kB here for features this app does not use.
    // 782 -> 769: Vite 8's bundler and minifier; measured on that build.
    expect(rawKib, `global entry grew to ${rawKib} KiB`).toBeLessThanOrEqual(769);
    // gzip 240 -> 241: the distribution route's definition crosses the next
    // rounded KiB, as its raw size does above.
    // gzip 241 -> 242: the chart menu, the same 4.4 kB of code as the raw
    // 749 -> 754 above, compressed.
    // gzip 242 -> 244: the treemap and its layout, the raw 754 -> 758 above,
    // compressed; 244 KiB measured on #13733's build.
    // gzip 244 -> 246: the heatmap, the raw 758 -> 761 above, compressed, by
    // the same estimate.
    // gzip 246 -> 245: the hub prose, the raw 767 -> 762 above, compressed.
    // gzip 245 -> 251: the dependency updates, the raw 762 -> 782 above.
    // gzip 251 -> 242: the raw 782 -> 769 above.
    expect(gzipKib, `global entry grew to ${gzipKib} KiB gzip`).toBeLessThanOrEqual(242);
    const source = entry.toString("utf8");
    expect(source, "the global entry includes the runtime summary table").not.toContain(
      "AdminUtils.FlowBurnBonusBpsSet",
    );
    expect(source, "the global entry contains the hub pages' prose").not.toContain(
      "A subnet is a self-contained incentive mechanism",
    );
    // Query keys, not module names: the entry lists the split modules' files.
    for (const key of [
      "subnet-hyperparams-history",
      "validator-operator-directory",
      "account-balance-history",
    ]) {
      expect(source, `the global entry contains the ${key} query`).not.toContain(key);
    }
  });
});

test.describe("#11319 the SEO invariants are derived, not listed", () => {
  // Every SEO property this repo has fixed was re-broken by a route family that
  // shipped later:
  //
  //   /news shipped after buildBreadcrumb   -> 285 pages, no BreadcrumbList (#11303)
  //   /news shipped after the sitemap       -> 161 pages reachable from nothing (#11277)
  //   the API-reference generator wrote children and no index, three times (#11234, #11287)
  //   server.og-copy.test.ts hand-listed ALLOW_GENERIC, which hid what it named (#11294)
  //
  // The pattern is always the same: a gate that lists its subjects goes blind to
  // the next one. So the subjects here come from sitemap.xml, and one page per
  // FAMILY is sampled — a family being the first two path segments. A new route
  // family is covered the moment it enters the sitemap, with nobody remembering
  // to add it.
  //
  // Sampling by family rather than exhaustively keeps this bounded: the sitemap
  // is ~1,900 URLs and the families are a couple of dozen.

  const DESCRIPTION_MAX = 160;
  /**
   * Minimum share of tokens that are words rather than identifiers.
   *
   * The floor #11313 §3 ships under. `?tab=metagraph` renders 8,112 words of
   * which 45% are ss58 hashes and bare numbers — the page shape that put 5,797
   * URLs in "Crawled – currently not indexed". Any page family we ask Google to
   * index has to clear this.
   */
  const MIN_PROSE_RATIO = 0.6;

  const decode = (value: string) =>
    value
      .replace(/&amp;/g, "&")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");

  /**
   * A bounded, derived sample: up to three second-level shapes per top-level
   * section.
   *
   * Two rules were tried and rejected against real data. "First two segments"
   * makes /subnets/64 and /validators/5Grwva… each their own family — 1,461 of
   * the sitemap's 1,945 URLs, a near-exhaustive crawl run three times per
   * suite. Adding an identifier regex fixed those but not /providers/{slug},
   * whose segments are words: still 184 families, 138 of them one provider each.
   *
   * Anything that tries to classify a segment as "an identifier" is guessing at
   * the route template from the outside. Capping per section does not: it needs
   * no such judgement, it is bounded by construction, and every top-level area
   * of the site is still represented — which is the property that matters, since
   * the failure this gate exists for is a whole page FAMILY shipping wrong
   * (#11303's 285 digests, #11277's 161), never one instance of one.
   */
  const PER_SECTION = 3;

  /** Representative URLs, derived from the live sitemap. */
  async function sampleByFamily(request: import("@playwright/test").APIRequestContext) {
    const xml = await (await request.get("/sitemap.xml")).text();
    const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
    expect(paths.length, "sitemap is empty").toBeGreaterThan(20);

    const bySection = new Map<string, Map<string, string>>();
    for (const path of paths) {
      const parts = path.split("/").filter(Boolean);
      const section = parts.length === 0 ? "/" : `/${parts[0]}`;
      const shape = parts.length > 1 ? `/${parts[0]}/${parts[1]}` : section;
      const shapes = bySection.get(section) ?? new Map<string, string>();
      if (!shapes.has(shape) && shapes.size < PER_SECTION) shapes.set(shape, path);
      bySection.set(section, shapes);
    }

    const sample = [...bySection.values()].flatMap((shapes) => [...shapes.entries()]);
    // A sample that collapsed to nothing would make every assertion below pass
    // vacuously, and one that failed to collapse would make the suite crawl the
    // whole sitemap. Both are bugs in the rule above, so both fail here.
    expect(sample.length, "sampler returned nothing").toBeGreaterThan(10);
    expect(sample.length, "sampler is not bounded").toBeLessThan(60);
    return sample.sort(([a], [b]) => a.localeCompare(b));
  }

  test("every page family describes itself, within budget", async ({ request }) => {
    // Extends #11258's docs-only check to the whole sitemap. An empty
    // description is worse than none — 290 pages shipped `content=""`.
    const failures: string[] = [];
    for (const [family, path] of await sampleByFamily(request)) {
      const response = await request.get(path);
      if (!(response.headers()["content-type"] ?? "").includes("text/html")) continue;
      const raw = /<meta name="description" content="([^"]*)"/.exec(await response.text())?.[1];
      const description = decode(raw ?? "");
      if (!description) failures.push(`${family} (${path}): no description`);
      else if (description.length > DESCRIPTION_MAX) {
        failures.push(`${family} (${path}): ${description.length} chars`);
      }
    }
    expect(failures, `page families with a bad description:\n${failures.join("\n")}`).toStrictEqual(
      [],
    );
  });

  test("every Dataset asserts when it was last modified", async ({ request }) => {
    // #11314 added dateModified to subnet and provider records. This is what
    // stops the NEXT Dataset-emitting family shipping without it — the exact
    // way /news shipped without a BreadcrumbList.
    const failures: string[] = [];
    for (const [family, path] of await sampleByFamily(request)) {
      const response = await request.get(path);
      if (!(response.headers()["content-type"] ?? "").includes("text/html")) continue;
      const html = await response.text();
      const nodes = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
        .flatMap((m) => {
          const parsed = JSON.parse(m[1]!) as Record<string, unknown>;
          return (parsed["@graph"] as Record<string, unknown>[]) ?? [parsed];
        })
        .filter((node) => node["@type"] === "Dataset");
      for (const node of nodes) {
        // No exemptions since #11613: the one Dataset that carried no publish
        // timestamp of its own was the /subnets/with-api facet, and that page
        // is a filter on /subnets now rather than a URL emitting its own node.
        if (!node.dateModified) {
          failures.push(`${family} (${path}): Dataset "${node.identifier}" has no dateModified`);
        }
      }
    }
    expect(failures, `Datasets missing dateModified:\n${failures.join("\n")}`).toStrictEqual([]);
  });

  test("no page family is mostly identifiers", async ({ request }) => {
    const failures: string[] = [];
    for (const [family, path] of await sampleByFamily(request)) {
      const response = await request.get(path);
      if (!(response.headers()["content-type"] ?? "").includes("text/html")) continue;
      const text = (await response.text())
        .replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&[a-z#0-9]+;/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
      const tokens = text.split(" ").filter(Boolean);
      if (tokens.length < 50) continue;
      // ss58 addresses, hex hashes and bare numbers — the tokens that inflate a
      // word count without telling a reader anything.
      const identifiers = tokens.filter(
        (t) =>
          /^5[A-HJ-NP-Za-km-z1-9]{6,}$/.test(t) ||
          /^0x[0-9a-f]+$/i.test(t) ||
          /^[\d.,%τ$-]+$/.test(t),
      ).length;
      const ratio = (tokens.length - identifiers) / tokens.length;
      if (ratio < MIN_PROSE_RATIO) {
        failures.push(`${family} (${path}): ${Math.round(ratio * 100)}% prose`);
      }
    }
    expect(
      failures,
      `page families below the ${MIN_PROSE_RATIO * 100}% prose floor:\n${failures.join("\n")}`,
    ).toStrictEqual([]);
  });
});

test.describe("#11613 the sitemap stops advertising the retired routes", () => {
  // The category pages and the API facet were sitemap entries until they folded
  // into /subnets. A sitemap that keeps listing them asks a crawler to spend
  // budget on a redirect and refills the "Page with redirect" bucket #11204
  // emptied — so this is the half of the retirement that the 301s above cannot
  // prove on their own.
  test("no retired URL is offered for indexing", async ({ request }) => {
    const xml = await (await request.get("/sitemap.xml")).text();
    const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
    // The positive control: an empty or truncated sitemap would satisfy every
    // assertion below while proving nothing.
    expect(paths.length, "the sitemap is empty — nothing below is meaningful").toBeGreaterThan(100);
    expect(paths, "the subnet index is missing from the sitemap").toContain("/subnets");

    const retired = paths.filter(
      (p) =>
        p === "/revenue" ||
        p === "/leaderboards" ||
        p === "/subnets/with-api" ||
        p.startsWith("/subnets/category"),
    );
    expect(retired, `the sitemap lists ${retired.length} retired URL(s)`).toStrictEqual([]);
  });
});

// Parse the raw Worker response in an inert document: no hydration can repair
// or add the tags seen by a crawler, and no external document resources load.
async function socialHead(page: Page, html: string) {
  return page.evaluate((source) => {
    const head = new DOMParser().parseFromString(source, "text/html").head;
    return {
      titles: [...head.querySelectorAll("title")].map((tag) => tag.textContent),
      meta: [...head.querySelectorAll("meta")].map((tag) => ({
        key: tag.getAttribute("property") ?? tag.getAttribute("name"),
        content: tag.getAttribute("content"),
      })),
      canonicals: [...head.querySelectorAll('link[rel="canonical"]')].map((tag) =>
        tag.getAttribute("href"),
      ),
      documents: [...head.querySelectorAll('script[type="application/ld+json"]')]
        .map((tag) => JSON.parse(tag.textContent ?? "{}") as Record<string, unknown>)
        .filter((value) => value["@type"] === "Article" || value["@type"] === "TechArticle"),
    };
  }, html);
}

test.describe("#12103 one coherent social preview survives Worker HTML rewriting", () => {
  test.beforeAll(() => {
    expect(sharingIdentity.version).toBe(1);
    expect(sharingIdentity.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  const routes = [
    "/",
    "/validators",
    "/settings",
    "/compare?subnets=1,19",
    "/about",
    "/privacy",
    "/terms",
    "/docs",
    "/docs/",
    "/docs/feeds",
    "/news",
    "/news/",
    "/news/sn38/2026-w25",
    "/subnets/1",
    "/validators/5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
    "/accounts/5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9",
    "/providers/lium",
    "/blocks/8713384",
    "/extrinsics/0x986f1f7da3d93882e8c19bbe3b303ef8ba5454062272446598d17aa599ca4428",
    "/events/8713384/0",
    "/events/8713384/320",
  ];
  for (const route of routes) {
    test(`${route} exposes one image, matching alt and canonical metadata`, async ({
      request,
      page,
    }) => {
      let response = await request.get(route, { maxRedirects: 0 });
      let finalRoute = route;
      if (route === "/docs/" || route === "/news/") {
        expect(response.status()).toBe(307);
        const location = new URL(response.headers()["location"]!, "https://metagraph.sh");
        expect(location.pathname).toBe(route.slice(0, -1));
        finalRoute = location.pathname;
        response = await request.get(finalRoute, { maxRedirects: 0 });
      }
      expect(response.status()).toBe(200);
      const head = await socialHead(page, await response.text());
      await test.info().attach("social-metadata", {
        body: JSON.stringify({ route, finalRoute, status: response.status(), ...head }, null, 2),
        contentType: "application/json",
      });
      const values = (key: string) =>
        head.meta.filter((tag) => tag.key === key).map((tag) => tag.content);
      expect(head.titles).toHaveLength(1);
      expect(values("og:title")).toHaveLength(1);
      expect(values("og:description")).toHaveLength(1);
      expect(values("og:image")).toHaveLength(1);
      const image = new URL(values("og:image")[0]!);
      expect(image.origin).toBe("https://metagraph.sh");
      expect(image.pathname).toBe("/og");
      const imageVersion = image.searchParams.get("logop")
        ? `${OG_CARD_VERSION}-${sharingIdentity.sha256}`
        : OG_CARD_VERSION;
      expect(image.searchParams.getAll("v")).toEqual([imageVersion]);
      expect(values("twitter:card")).toEqual(["summary_large_image"]);
      expect(values("twitter:image")).toEqual(values("og:image"));
      expect(values("og:image:width")).toEqual(["1200"]);
      expect(values("og:image:height")).toEqual(["630"]);
      const imageTitle = image.searchParams.get("title");
      expect(imageTitle).toBeTruthy();
      const subtitle = image.searchParams.get("subtitle");
      if (route === "/") {
        expect(imageTitle).toBe("Bittensor, measured.");
        expect(subtitle).toBe("Explore the chain, subnets and public interfaces.");
      }
      if (route === "/agents") {
        expect(imageTitle).toBe("Bittensor in a box");
        expect(subtitle).toBe("Subnets, native APIs and chain data. One MCP.");
        expect(image.searchParams.get("accent")).toBe("agent");
      }
      const identifier = image.searchParams.get("identifier");
      const subject =
        identifier && identifier !== imageTitle ? `${imageTitle} — ${identifier}` : imageTitle;
      const alt = subtitle ? `${subject} — ${subtitle}` : subject;
      expect(values("og:image:alt")).toEqual([alt]);
      expect(values("twitter:image:alt")).toEqual([alt]);
      const canonical = `https://metagraph.sh${new URL(finalRoute, "https://metagraph.sh").pathname}`;
      expect(head.canonicals).toEqual([canonical]);
      expect(values("og:url")).toEqual([canonical]);
      if (/^\/(?:about|privacy|terms|settings|compare)(?:[?/#]|$)/.test(route)) {
        expect(values("og:title")).toEqual(head.titles);
        expect(values("og:description")).toEqual(values("description"));
      }
      if (/^\/(?:docs|news)(?:\/|$)/.test(route)) {
        expect(head.documents).toHaveLength(1);
        expect(head.documents[0]!.image).toBe(image.href);
      }
      if (route.startsWith("/events/")) {
        expect(image.searchParams.get("identifier")).toBe(
          `Block #8713384 · Event #${route.split("/").at(-1)}`,
        );
        expect(image.searchParams.has("stat1")).toBe(false);
        expect(imageTitle).not.toBe("Metagraphed");
      }
      if (route === "/blocks/8713384") {
        expect(imageTitle).toBe("Block #8713384");
      }
      if (route.startsWith("/extrinsics/")) {
        expect(imageTitle).not.toBe("Metagraphed");
        expect(image.searchParams.get("subtitle")).toBe(
          "Call data, signer, result and emitted events.",
        );
      }
      if (route.startsWith("/subnets/") || route.startsWith("/providers/")) {
        expect(image.searchParams.has("status")).toBe(false);
        expect(image.searchParams.get("subtitle")).not.toMatch(/live|healthy|failed/);
      }
      if (
        route.startsWith("/validators") ||
        route.startsWith("/compare") ||
        route === "/settings"
      ) {
        expect(values("og:description").join(" ")).not.toMatch(
          /APY|stake value|staking history|portfolio/i,
        );
        expect(image.searchParams.get("subtitle")).not.toMatch(
          /APY|stake value|staking history|portfolio/i,
        );
        expect([...image.searchParams.values()].join(" ")).not.toContain("Stake value");
      }
    });
  }
  for (const route of [
    "/events/8713384/999999",
    "/events/bad/0",
    "/docs/not-a-real-page",
    "/news/not-a-real-page",
    "/validators/bad",
  ]) {
    test(`${route} keeps a missing-page title and noindex without claiming a resolved image`, async ({
      request,
      page,
    }) => {
      const response = await request.get(route, { maxRedirects: 0 });
      expect(response.status()).toBe(404);
      const head = await socialHead(page, await response.text());
      await test.info().attach("social-metadata", {
        body: JSON.stringify({ route, status: response.status(), ...head }, null, 2),
        contentType: "application/json",
      });
      expect(head.titles).toHaveLength(1);
      expect(head.titles[0]).toContain("not found");
      // The explicit noindex remains authoritative alongside the global
      // preview defaults; do not infer absence from a generic 404 body alone.
      expect(head.meta.filter((tag) => tag.key === "robots")).toContainEqual({
        key: "robots",
        content: "noindex",
      });
      expect(
        head.meta.filter((tag) => tag.key === "og:image" || tag.key === "twitter:image"),
      ).toEqual([]);
      expect(head.documents).toEqual([]);
    });
  }
});

// The setup guide must keep clients on the bounded catalog rather than the
// former eager/core recommendation, which consumes unnecessary chat context.
test("MCP setup guide recommends discovery and retains every compatibility profile", async ({
  page,
}) => {
  await gotoThroughRestart(page, "/docs/mcp");
  await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
  await expect(page.locator("h1")).toHaveText("MCP");
  const text = await page.locator("main").innerText();
  expect(text).toContain("Default to /mcp.");
  expect(text).toContain("/mcp/core");
  expect(text).toContain("/mcp?catalog=full");
  expect(text).toContain("search_tools");
  expect(text).toContain("invoke_read_tool");
  expect(text).toContain("next_cursor");
  expect(text).toContain("search_page_size=1");
  expect(text).toContain("Authentication is required; sign-in is free.");
  expect(text).toContain("OAuth metadata, client registration");
  expect(text).not.toContain("Anonymous access works");
  expect(text).not.toContain("no key, no account");
  expect(text).not.toMatch(/406K|43K|23-tool|full catalog · 240/);
  const snippets = await page.locator("pre").allTextContents();
  const setup = snippets.filter(
    (snippet) =>
      snippet.includes("https://api.metagraph.sh/mcp") &&
      (snippet.trim().startsWith("claude ") || snippet.trim().startsWith("{")),
  );
  expect(setup.length).toBe(5);
  for (const snippet of setup) {
    expect(snippet).not.toContain("/mcp/core");
    expect(snippet).not.toContain("catalog=full");
  }
});

// Limit extra evidence to these two client-loader tests and the local API path.
// No interception/readiness behavior is added by these observers.
type ClientLoaderFixtureObservation = {
  fixture_registered: boolean;
  recovery_enabled: boolean;
  api_requests: number;
  requests_before_fixture: number;
  fixture_matches: number;
  fulfilled_503: number;
  continued_to_stub: number;
};
const clientLoaderDiagnostics = new WeakMap<
  Page,
  {
    runtime: Awaited<ReturnType<typeof startRuntimeDiagnostics>>;
    fixture: ClientLoaderFixtureObservation;
    apiPath: string;
    events: Array<Record<string, unknown>>;
    dropped: number;
    cleanup: () => void;
  }
>();
test.beforeEach(async ({ page, baseURL }, testInfo) => {
  const suffix = " client loader failure preserves navigation and keyboard Retry recovers";
  const apiPath =
    testInfo.title === `/subnets${suffix}`
      ? "/api/v1/subnets"
      : testInfo.title === `/${suffix}`
        ? "/api/v1/economics"
        : null;
  if (!apiPath) return;
  const started = Date.now();
  const observation = {
    runtime: await startRuntimeDiagnostics(page, baseURL),
    fixture: {
      fixture_registered: false,
      recovery_enabled: false,
      api_requests: 0,
      requests_before_fixture: 0,
      fixture_matches: 0,
      fulfilled_503: 0,
      continued_to_stub: 0,
    },
    apiPath,
    events: [] as Array<Record<string, unknown>>,
    dropped: 0,
    cleanup: () => {},
  };
  const record = (event: string, request: Request, status?: number) => {
    const url = new URL(request.url());
    if (url.origin !== "http://127.0.0.1:8081" || url.pathname !== apiPath) return;
    if (event === "request") {
      observation.fixture.api_requests += 1;
      if (!observation.fixture.fixture_registered) observation.fixture.requests_before_fixture += 1;
    }
    if (observation.events.length >= 32) {
      observation.dropped += 1;
      return;
    }
    observation.events.push({
      elapsed_ms: Date.now() - started,
      event,
      path: url.pathname,
      method: request.method(),
      navigation: request.isNavigationRequest(),
      status,
      fixture_registered: observation.fixture.fixture_registered,
      recovery_enabled: observation.fixture.recovery_enabled,
    });
  };
  const onRequest = (request: Request) => record("request", request);
  const onResponse = (response: Response) =>
    record("response", response.request(), response.status());
  const onFailed = (request: Request) => record("request-failed", request);
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  observation.cleanup = () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailed);
  };
  clientLoaderDiagnostics.set(page, observation);
});
test.afterEach(async ({ page }, testInfo) => {
  const observation = clientLoaderDiagnostics.get(page);
  if (!observation) return;
  observation.cleanup();
  try {
    await observation.runtime.attach(testInfo);
  } finally {
    await testInfo.attach("critical-loader-fixture-observations", {
      contentType: "application/json",
      body: JSON.stringify({
        version: 1,
        status: testInfo.status,
        retry: testInfo.retry,
        critical_api_path: observation.apiPath,
        fixture: observation.fixture,
        event_cap: 32,
        dropped_events: observation.dropped,
        events: observation.events,
      }),
    });
  }
});

// These cover client route-loader rejection/recovery. Browser interception
// cannot qualify the raw SSR error status, which remains a separate boundary.
test.describe("client loader recovery", () => {
  // page.route cannot intercept requests intercepted by a service worker.
  // Keep only these two HTTP-fixture cases within Playwright's routing boundary.
  test.use({ serviceWorkers: "block" });

  for (const destination of [
    {
      path: "/",
      apiPath: "/api/v1/economics",
      link: "Metagraphed — home",
      heading: "Bittensor, measured.",
    },
    {
      path: "/subnets",
      apiPath: "/api/v1/subnets",
      link: "Subnets",
      heading: "Subnets",
    },
  ] as const) {
    test(`${destination.path} client loader failure preserves navigation and keyboard Retry recovers`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoThroughRestart(page, "/about");
      await expect(
        page.getByRole("heading", { name: "Methodology & scope", level: 1 }),
      ).toBeVisible();
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const origin = new URL(page.url()).origin;
      let unavailable = true;
      let criticalRequests = 0;
      const fixtureObservation = clientLoaderDiagnostics.get(page)?.fixture;
      await page.route("http://127.0.0.1:8081/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname !== destination.apiPath) {
          await route.continue();
          return;
        }
        criticalRequests += 1;
        if (fixtureObservation) fixtureObservation.fixture_matches += 1;
        if (unavailable) {
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            headers: { "access-control-allow-origin": origin },
            body: JSON.stringify({
              ok: false,
              error: {
                code: "data_tier_unavailable",
                message: "Critical route fixture unavailable",
              },
            }),
          });
          if (fixtureObservation) fixtureObservation.fulfilled_503 += 1;
        } else {
          await route.continue();
          if (fixtureObservation) fixtureObservation.continued_to_stub += 1;
        }
      });
      if (fixtureObservation) fixtureObservation.fixture_registered = true;
      await page
        .locator("header")
        .getByRole("link", { name: destination.link, exact: true })
        .click();
      const notice = page
        .getByRole("status")
        .filter({ hasText: "Data source temporarily unavailable" });
      await expect(notice).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(destination.path);
      expect(criticalRequests).toBeGreaterThan(0);
      await expect(
        page.locator("header").getByRole("link", { name: "Metagraphed — home", exact: true }),
      ).toBeVisible();
      await expect(
        page.locator("header").getByRole("link", { name: "Subnets", exact: true }),
      ).toBeVisible();
      const beforeRetry = criticalRequests;
      unavailable = false;
      if (fixtureObservation) fixtureObservation.recovery_enabled = true;
      const retry = notice.getByRole("button", { name: "Retry", exact: true });
      await retry.focus();
      await expect(retry).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("heading", { name: destination.heading, level: 1 }),
      ).toBeVisible();
      await expect(notice).toHaveCount(0);
      expect(criticalRequests).toBeGreaterThan(beforeRetry);
    });
  }
});
