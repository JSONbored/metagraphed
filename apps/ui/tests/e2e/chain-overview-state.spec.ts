import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const DELAYED_READS = [
  "**/api/v1/chain/calls*",
  "**/api/v1/chain/fees*",
  "**/api/v1/chain/stake-flow*",
  "**/api/v1/chain/concentration*",
  "**/api/v1/chain/emission-pipeline*",
  "**/api/v1/runtime*",
  "**/api/v1/sudo*",
  "**/api/v1/governance/config-changes*",
];

test.describe("Chain overview secondary query states", () => {
  // Browser routing must see the activity request; an installed service
  // worker can otherwise satisfy it before Playwright can inject the degraded
  // contract used by the first regression.
  test.use({ serviceWorkers: "block" });

  test("shows the full supply percentage and halving countdown at 375px", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.route("**/api/v1/chain/tokenomics*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: {
            block: 9_760_000,
            total_issuance_tao: 11_810_000,
            max_supply_tao: 21_000_000,
            block_emission_tao: 0.5,
            halvings: 1,
            next_halving: {
              starts_at_issuance_tao: 15_750_000,
              remaining_tao: 3_940_000,
              earliest_at: new Date(Date.now() + 1_095 * 86_400_000).toISOString(),
            },
            tao_removal: { mode: "recycle", burned_tao: 3_677, recycled_tao: 5 },
          },
        },
      }),
    );
    await gotoThroughRestart(page, "/chain/economics");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    // The server already read the supply for the hero; a refresh takes the
    // response this test supplies.
    await page.getByRole("button", { name: "refresh" }).click();
    const section = page.locator("#chain-supply");
    await section.scrollIntoViewIfNeeded();
    const values = section.locator(".mg-facts .mg-fact-value");
    await expect(values.first()).toHaveText("11.81Mτ (56.24%)");
    await expect(values.last()).toContainText("1,095 days");
    await expect(section).toContainText("issuance includes 3.7kτ burned since runtime 508");
    await page.evaluate(() => document.fonts.ready);
    const clipped = await values.evaluateAll((nodes) =>
      nodes.filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.textContent),
    );
    expect(clipped).toEqual([]);
  });

  test("distinguishes unsupported Root holdings from an empty ledger", async ({ page }) => {
    await page.route("**/api/v1/subnets/0/holders*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: { netuid: 0, holders: [], degraded: { reason: "root_not_in_alpha_map" } },
        },
      }),
    );
    await gotoThroughRestart(page, "/subnets/0/holders");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const section = page.locator("section#holders");
    await expect(section).toContainText("Root TAO holdings are outside the subnet alpha ledger.");
    await expect(section).not.toContainText("No TAO holders");
    await expect(section).not.toContainText("unproven");
  });

  test("defers Gamma reads until expanded and reveals linked panels", async ({ page }) => {
    const reads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/") && path.includes("/gamma")) reads.push(path);
    });
    await gotoThroughRestart(page, "/chain/economics");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const summary = page.getByText("Gamma settings, deposits and spending");
    await summary.scrollIntoViewIfNeeded();
    await expect(page.locator("#gamma-heading")).toBeHidden();
    expect(reads).toEqual([]);
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#gamma-heading")).toBeVisible();
    await page.locator("#gamma").scrollIntoViewIfNeeded();
    await expect.poll(() => reads).toContain("/api/v1/chain/gamma");
    await summary.click();
    await expect(page.locator("#gamma-heading")).toBeHidden();
    await gotoThroughRestart(page, "/chain/economics#gamma-spends");
    await expect(page.locator("#gamma-spends-heading")).toBeVisible();
  });

  test("links the evidence the overview used to nest to the economics page", async ({ page }) => {
    await gotoThroughRestart(page, "/chain#lending");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    for (const id of ["chain-supply", "chain-yield", "chain-holders", "lending", "gamma-spends"]) {
      const link = page.locator(`#${id} a`);
      await expect(link).toHaveAttribute("href", `/chain/economics#${id}`);
    }
    await page.locator("#lending a").click();
    await expect(page).toHaveURL("/chain/economics#lending");
    await expect(page.locator("#lending-heading")).toBeInViewport();
    const pages = page.getByRole("navigation", { name: "Chain pages" });
    await expect(pages.getByRole("link", { name: "Economics" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test("keeps independent chain sections available when daily activity is unverified", async ({
    page,
  }) => {
    let activityUnavailable = true;
    let activityRouteHits = 0;
    await page.route("**/api/v1/chain/activity*", async (route) => {
      activityRouteHits += 1;
      if (!activityUnavailable) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: {
          "access-control-allow-origin": "*",
          "access-control-expose-headers": "x-metagraph-degraded",
          "x-metagraph-degraded": "tier_unavailable",
        },
        body: JSON.stringify({
          ok: true,
          data: {
            schema_version: 1,
            window: "7d",
            observed_at: null,
            day_count: 0,
            days: [],
          },
        }),
      });
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, "/chain");

    await expect(page.getByRole("heading", { level: 1, name: "Chain" })).toBeVisible();
    // The production Worker can stream a fresh dehydrated activity result
    // before browser routing is installed. The hero refresh invalidates that
    // cache and exercises the client-side degraded response deterministically.
    await page.getByRole("button", { name: "refresh" }).click();
    await expect.poll(() => activityRouteHits).toBeGreaterThan(0);
    await expect(page.getByRole("status")).toContainText("Data source temporarily unavailable");
    await expect(page.getByRole("status")).toContainText("no zero or empty result is shown");
    await expect(page.locator("section#throughput")).toBeVisible();
    await expect(page.getByRole("link", { name: "blocks", exact: true })).toBeVisible();
    await expect(page.getByText(/0 extrinsics across 0 modules/)).toHaveCount(0);

    activityUnavailable = false;
    await page.getByRole("status").getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("status")).toHaveCount(0);

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  });

  test("keeps the UID share scale separate from the Gini coefficient", async ({ page }) => {
    await page.route("**/api/v1/chain/concentration*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: {
            stake: {
              holders: 100,
              nakamoto_coefficient: 3,
              gini: 0.715,
              top_1pct_share: 0.3,
              top_20pct_share: 0.8,
            },
          },
        },
      }),
    );
    await gotoThroughRestart(page, "/chain");
    const section = page.locator("section#concentration");
    await section.scrollIntoViewIfNeeded();
    const rail = section.getByRole("group", { name: "Voting weight concentration by UID" });
    await expect(rail).toContainText("Top 1% of UIDs");
    await expect(rail).toContainText("80.0%");
    await expect(rail).not.toContainText("Gini");
    await expect(section).toContainText("Gini 0.715");
    await expect(section).toContainText("Nakamoto 3");
    await expect(section).toContainText("Root stake can contribute on multiple subnets");
  });

  test("starts only the opening throughput reading and keeps later analytics structured", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    let release: (() => void) | undefined;
    const continueReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested: string[] = [];
    for (const pattern of DELAYED_READS) {
      await page.route(pattern, async (route) => {
        requested.push(new URL(route.request().url()).pathname);
        await continueReads;
        await route.continue();
      });
    }

    await gotoThroughRestart(page, "/chain");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);

    const throughput = page.locator("#throughput .mg-composition");
    const fees = page.locator("#chain-fees .mg-line-plot");
    const flow = page.getByRole("group", { name: "Stake moved per subnet" });
    const concentration = page.getByRole("group", { name: "Voting weight concentration by UID" });
    const emission = page.getByRole("group", {
      name: "Subnets by the share of emission they receive",
    });
    const governance = page.getByRole("table", {
      name: "Runtime upgrades, sudo calls and config changes",
    });

    await expect(throughput).toHaveAttribute("data-loading", "true");
    await expect(fees).toHaveAttribute("aria-busy", "true");
    await expect(flow).toHaveAttribute("aria-busy", "true");
    await expect(concentration).toHaveAttribute("aria-busy", "true");
    await expect(emission).toHaveAttribute("aria-busy", "true");
    await expect(governance.locator(".mg-dt-skeleton")).toHaveCount(8);
    await expect(page.getByText("7d · signed extrinsic fees · chain-direct")).toBeVisible();
    await expect.poll(() => requested).toContain("/api/v1/chain/calls");
    for (const path of [
      "/api/v1/chain/fees",
      "/api/v1/chain/stake-flow",
      "/api/v1/chain/concentration",
      "/api/v1/chain/emission-pipeline",
      "/api/v1/runtime",
      "/api/v1/sudo",
      "/api/v1/governance/config-changes",
    ]) {
      expect(requested).not.toContain(path);
    }

    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    for (const [section, path] of [
      ["fees", "/api/v1/chain/fees"],
      ["stake-flow", "/api/v1/chain/stake-flow"],
      ["concentration", "/api/v1/chain/concentration"],
      ["emission", "/api/v1/chain/emission-pipeline"],
      ["governance", "/api/v1/runtime"],
    ] as const) {
      await page
        .locator(`section#${section}`)
        .evaluate((element) => element.scrollIntoView({ block: "center" }));
      await expect.poll(() => requested.includes(path)).toBe(true);
    }
    await expect.poll(() => requested.includes("/api/v1/sudo")).toBe(true);
    await expect.poll(() => requested.includes("/api/v1/governance/config-changes")).toBe(true);
    await expect(fees).toHaveAttribute("aria-busy", "true");
    await expect(flow).toHaveAttribute("aria-busy", "true");
    await expect(concentration).toHaveAttribute("aria-busy", "true");
    await expect(emission).toHaveAttribute("aria-busy", "true");
    await expect(governance.locator(".mg-dt-skeleton")).toHaveCount(8);
    await expect(flow.locator(".mg-rails-row--skeleton")).toHaveCount(12);
    await expect(emission.locator(".mg-rails-row--skeleton")).toHaveCount(10);
    await expect(page.getByText("Loading 7d call mix · chain-direct · row by row:")).toBeVisible();
    await expect(page.getByText("Loading live emission state · chain-direct")).toBeVisible();
    await expect(page.getByText(/0 extrinsics across 0 modules/)).toHaveCount(0);

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);

    const completedReads = [...new Set(requested)].map((path) =>
      page.waitForResponse((response) => new URL(response.url()).pathname === path),
    );
    release?.();
    await Promise.all(completedReads);
    await expect(throughput).not.toHaveAttribute("data-loading", "true");
    await expect(fees).not.toHaveAttribute("aria-busy", "true");
    await expect(flow).not.toHaveAttribute("aria-busy", "true");
    await expect(concentration).not.toHaveAttribute("aria-busy", "true");
    await expect(emission).not.toHaveAttribute("aria-busy", "true");
    await expect(governance.locator(".mg-dt-skeleton")).toHaveCount(0);
  });

  test("keeps an unavailable governance history actionable rather than calling it empty", async ({
    page,
  }) => {
    for (const pattern of [
      "**/api/v1/runtime*",
      "**/api/v1/sudo*",
      "**/api/v1/governance/config-changes*",
    ]) {
      await page.route(pattern, async (route) => {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "fixture_failure", message: "Governance fixture failed" },
          }),
        });
      });
    }

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, "/chain");
    await page.locator("section#governance").scrollIntoViewIfNeeded();

    await expect(page.getByRole("alert")).toContainText("Couldn't load governance changes");
    await expect(
      page.getByText("No governance changes were indexed for this history."),
    ).toHaveCount(0);
  });
});
