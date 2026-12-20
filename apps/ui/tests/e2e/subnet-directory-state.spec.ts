import { expect, test, type Page } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart";

test.use({ serviceWorkers: "block" });

type ApplicationSubnet = {
  netuid: number;
  name: string;
  slug: string;
  surface_count?: number;
};

async function fixture(page: Page, additionalSubnets: ApplicationSubnet[] = []) {
  const state = {
    healthFails: false,
    catalogFails: false,
    emptyCatalog: false,
    emptyHealth: false,
    malformedCatalog: false,
    noServices: false,
    release: () => {},
  };
  let gate: Promise<void> | undefined;
  const pause = () => {
    gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });
  };
  const envelope = (data: unknown) => ({
    ok: true,
    data,
    meta: { generated_at: "2026-09-05T12:00:00Z" },
  });
  await page.route("**/api/v1/subnets?*", (route) =>
    route.fulfill({
      json: envelope({
        subnets: [
          { netuid: 0, name: "Root", slug: "root", status: "active", subnet_type: "root" },
          {
            netuid: 19,
            name: "Example subnet with a deliberately long identity",
            slug: "example",
            status: "active",
            subnet_type: "application",
          },
          ...additionalSubnets.map((subnet) => ({
            ...subnet,
            status: "active",
            subnet_type: "application",
          })),
        ],
      }),
    }),
  );
  await page.route("**/api/v1/health", async (route) => {
    await gate;
    await route.fulfill(
      state.healthFails
        ? {
            status: 503,
            json: {
              ok: false,
              error: { code: "upstream_error", message: "Health fixture unavailable" },
            },
          }
        : {
            json: envelope({
              subnets: state.emptyHealth
                ? []
                : [
                    { netuid: 0, status: "degraded" },
                    { netuid: 19, status: "failed" },
                  ],
            }),
          },
    );
  });
  await page.route("**/api/v1/agent-catalog", async (route) => {
    await gate;
    await route.fulfill(
      state.catalogFails
        ? {
            status: 503,
            json: {
              ok: false,
              error: { code: "upstream_error", message: "Catalog fixture unavailable" },
            },
          }
        : {
            json: envelope(
              state.malformedCatalog
                ? null
                : {
                    subnets: state.emptyCatalog
                      ? []
                      : [
                          { netuid: 19, service_count: 1, service_kinds: ["openapi"] },
                          ...additionalSubnets
                            .filter((subnet) => subnet.surface_count === 0)
                            .map(({ netuid }) => ({ netuid, service_count: 0, service_kinds: [] })),
                        ],
                    blocked_subnets: state.emptyCatalog
                      ? []
                      : [
                          {
                            netuid: 0,
                            service_count: state.noServices ? 0 : 2,
                            agent_readiness: { status: "blocked", blockers: [] },
                          },
                        ],
                  },
            ),
          },
    );
  });
  return { state, pause };
}

async function enterDirectory(page: Page, width: number) {
  await gotoThroughRestart(page, "/settings");
  await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
  if (width < 768) {
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Site navigation" })
      .getByRole("link", { name: "Subnets", exact: true })
      .click();
  } else await page.getByRole("link", { name: "Subnets", exact: true }).first().click();
}

async function statusCells(page: Page, label: string) {
  const directory = page.locator("section#directory");
  const column = await directory
    .locator("thead th")
    .evaluateAll(
      (headers, name) => headers.findIndex((header) => header.textContent?.trim() === name),
      label,
    );
  expect(column).toBeGreaterThanOrEqual(0);
  return directory.locator(`tbody > tr.mg-dt-row > td:nth-child(${column + 1}) .mg-dt-status`);
}

async function selectFilter(page: Page, width: number, label: string, value: string) {
  const section = page.locator("section#directory");
  if (width < 1024) {
    await section.getByRole("button", { name: /^Filter subnets/ }).click();
    const dialog = page.getByRole("dialog", { name: "Filter subnets" });
    await dialog.getByRole("combobox", { name: label, exact: true }).selectOption(value);
    await dialog.getByRole("button", { name: "Show subnets", exact: true }).click();
  } else await section.getByRole("combobox", { name: label, exact: true }).selectOption(value);
}

for (const width of [375, 1280]) {
  test(`health filter matches normalized states and reset keeps Root reachable at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 812 });
    await fixture(page);
    await enterDirectory(page, width);
    const directory = page.locator("section#directory");
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(2);
    await selectFilter(page, width, "Surface health", "warn");
    await expect(page).toHaveURL(/health=warn/);
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(1);
    await expect(directory.locator('a[href="/subnets/0"]').first()).toBeVisible();
    await directory.getByRole("button", { name: "Reset all", exact: true }).click();
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  });

  test(`failed capability reads stay unknown and filter recovery preserves intent at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 812 });
    const { state } = await fixture(page);
    state.catalogFails = true;
    await enterDirectory(page, width);
    const directory = page.locator("section#directory");
    await expect(
      directory.getByText("Couldn't load subnet API specifications", { exact: true }),
    ).toBeVisible();
    await directory.getByRole("button", { name: / options$/ }).click();
    await page.getByRole("checkbox", { name: "API spec", exact: true }).check();
    await page.keyboard.press("Escape");
    await expect(await statusCells(page, "API spec")).toHaveText(["unknown", "unknown"]);
    await selectFilter(page, width, "API spec", "yes");
    await expect(
      directory.getByText(/These filters need data that is currently unavailable/),
    ).toBeVisible();
    await expect(directory.getByRole("table")).toHaveCount(0);
    await expect(page).toHaveURL(/api=true/);
    state.catalogFails = false;
    await directory.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(1);
    await expect(directory.locator('a[href="/subnets/19"]').first()).toBeVisible();
    await expect(page).toHaveURL(/api=true/);
    state.catalogFails = true;
    await page
      .getByRole("button", { name: /refresh/i })
      .first()
      .click();
    await expect(directory.getByText(/Previously loaded readings remain visible/)).toBeVisible();
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(1);
  });

  test(`pending filters and a successful empty API catalog have distinct states at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 812 });
    const { state, pause } = await fixture(page);
    pause();
    await enterDirectory(page, width);
    const directory = page.locator("section#directory");
    await selectFilter(page, width, "API spec", "yes");
    await expect(
      directory.getByText("Loading the data needed for these filters…", { exact: true }),
    ).toBeVisible();
    await expect(directory.getByRole("table")).toHaveCount(0);
    state.emptyCatalog = true;
    state.release();
    await expect(
      directory.getByText("No subnets match these filters.", { exact: true }),
    ).toBeVisible();
    await directory.getByRole("button", { name: "Reset all", exact: true }).click();
    await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(2);
  });
}

test("legacy degraded and failed URLs select the intended normalized health state after reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 812 });
  await fixture(page);
  for (const [legacy, current] of [
    ["degraded", "warn"],
    ["failed", "down"],
  ]) {
    await gotoThroughRestart(page, `/subnets?health=${legacy}`);
    const select = page
      .locator("section#directory")
      .getByRole("combobox", { name: "Surface health", exact: true });
    await expect(select).toHaveValue(current);
    await page.reload();
    await expect(select).toHaveValue(current);
  }
});

test("keeps directory controls and comparison through reload and back", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await fixture(page);
  await page.route("**/api/v1/subnets/19/profile?*", (route) =>
    route.fulfill({ json: { ok: true, data: { subnet: { netuid: 19, name: "Example" } } } }),
  );
  await enterDirectory(page, 1280);

  const directory = page.locator("section#directory");
  const query = directory.getByRole("searchbox", { name: "Search subnets" });
  const uidSort = directory.getByRole("button", { name: "UID", exact: true });
  const sortedUid = directory.getByRole("columnheader").filter({
    has: page.getByRole("button", { name: "UID", exact: true }),
  });
  const apiColumn = directory.getByRole("columnheader", { name: "API spec", exact: true });
  const comparison = directory.getByRole("checkbox", { name: "Remove SN19 from compare" });
  const rankings = page.locator("section#rankings");
  const validators = rankings.getByRole("radio", { name: "Validators", exact: true });
  const week = rankings.getByRole("radio", { name: "7d", exact: true });

  const rowLinks = directory.locator('tbody > tr.mg-dt-row a[href^="/subnets/"]');
  await expect(rowLinks).toHaveCount(2);
  await uidSort.click();
  await expect(sortedUid).toHaveAttribute("aria-sort", "ascending");
  await expect(rowLinks.first()).toHaveAttribute("href", "/subnets/0");
  await uidSort.click();
  await expect(sortedUid).toHaveAttribute("aria-sort", "descending");
  await expect(rowLinks.first()).toHaveAttribute("href", "/subnets/19");
  await query.fill("19");
  await directory.getByRole("button", { name: / options$/ }).click();
  await page.getByRole("checkbox", { name: "API spec", exact: true }).check();
  await page.keyboard.press("Escape");
  await directory.getByRole("checkbox", { name: "Add SN19 to compare" }).click();
  await validators.click();
  await week.click();

  const assertDirectory = async () => {
    await expect(query).toHaveValue("19");
    await expect(sortedUid).toHaveAttribute("aria-sort", "descending");
    await expect(apiColumn).toHaveCount(1);
    await expect(comparison).toBeChecked();
    await expect(validators).toBeChecked();
    await expect(week).toBeChecked();
  };

  await page.reload();
  await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
  await assertDirectory();
  await directory.locator('a[href="/subnets/19"]').first().click();
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeVisible();
  await page.goBack();
  await assertDirectory();
});

test("shows observed Root stake, missing prices and measured zero surfaces", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await fixture(page, [
    { netuid: 41, name: "Price missing", slug: "price-missing" },
    { netuid: 43, name: "No public surfaces", slug: "surface-poor", surface_count: 0 },
  ]);
  await page.route("**/api/v1/economics?*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          subnets: [
            {
              netuid: 0,
              alpha_price_tao: 1,
              alpha_market_cap_tao: 6_420_000,
              total_stake_alpha: 42,
              validator_count: 48,
              miner_count: 16,
            },
            { netuid: 19, alpha_price_tao: 0.0075, emission_share: 0.05 },
            { netuid: 41, emission_share: 0.02 },
          ],
        },
      },
    }),
  );
  await page.route("**/api/v1/subnets/0/profile?*", (route) =>
    route.fulfill({ json: { ok: true, data: { subnet: { netuid: 0, name: "Root" } } } }),
  );
  const rootHistoryWindows: (string | null)[] = [];
  await page.route("**/api/v1/subnets/0/history?*", (route) => {
    rootHistoryWindows.push(new URL(route.request().url()).searchParams.get("window"));
    return route.fulfill({
      json: {
        ok: true,
        data: {
          points: [
            { snapshot_date: "2026-12-05", total_stake_alpha: 40, total_emission_alpha: 2 },
            { snapshot_date: "2026-12-11", total_stake_alpha: 42, total_emission_alpha: 2 },
          ],
        },
      },
    });
  });
  const rootMarketReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/subnets/0/ohlc") {
      rootMarketReads.push(request.url());
    }
  });
  await enterDirectory(page, 1280);

  const directory = page.locator("section#directory");
  const rootLink = directory.locator('a[href="/subnets/0"]').first();
  const rows = directory.locator("tbody > tr.mg-dt-row");
  const root = rows.filter({ has: page.locator('a[href="/subnets/0"]') });
  const application = rows.filter({ has: page.locator('a[href="/subnets/19"]') });
  const priceMissing = rows.filter({ has: page.locator('a[href="/subnets/41"]') });
  const surfacePoor = rows.filter({ has: page.locator('a[href="/subnets/43"]') });
  const emission = directory.getByRole("columnheader", { name: /Est\. emission/ });
  await expect(emission).toHaveAttribute("aria-sort", "descending");
  await expect(rows.first()).toContainText("Example subnet");
  await emission.getByRole("button", { name: "Est. emission", exact: true }).click();
  await expect(emission).toHaveAttribute("aria-sort", "ascending");
  await expect(rows.first()).toContainText("Price missing");
  await expect(directory.getByRole("columnheader", { name: "Domain" })).toHaveCount(0);
  await directory.getByRole("button", { name: / options$/ }).click();
  await expect(page.getByRole("checkbox", { name: "Domain", exact: true })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "Surfaces", exact: true }).check();
  await page.getByRole("checkbox", { name: "API spec", exact: true }).check();
  await page.keyboard.press("Escape");
  const columnIndex = (label: string | RegExp) =>
    directory
      .getByRole("columnheader", { name: label, exact: true })
      .evaluate((cell) => (cell as HTMLTableCellElement).cellIndex);
  const priceColumn = await columnIndex(/^Price\b/);
  const surfacesColumn = await columnIndex("Surfaces");
  const apiColumn = await columnIndex("API spec");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(rootLink).toBeVisible();
      await expect(application.getByText("0.0075τ", { exact: true })).toBeVisible();
      await expect(root.getByText("1.0000τ", { exact: true })).toHaveCount(0);
      await expect(priceMissing.getByRole("link", { name: "Price missing" })).toBeVisible();
      await expect(priceMissing.locator("td").nth(priceColumn)).toHaveText("—");
      await expect(surfacePoor.getByRole("link", { name: "No public surfaces" })).toBeVisible();
      await expect(surfacePoor.locator("td").nth(surfacesColumn)).toHaveText("0");
      await expect(surfacePoor.locator("td").nth(apiColumn)).toHaveText("no");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
  }

  await rootLink.click();
  const hero = page.locator(".mg-hero--subnet");
  await expect(hero.getByRole("heading", { name: "Root", exact: true })).toBeVisible();
  const heroFacts = hero.locator(".mg-fact");
  const stake = heroFacts.filter({ has: page.locator("dt").filter({ hasText: /^Total stake/ }) });
  await expect(stake.locator("dd")).toHaveText(/^42(?:\.0+)?τ$/);
  const heroLabels = heroFacts.locator("dt");
  await expect(heroLabels.filter({ hasText: /^Alpha price/ })).toHaveCount(0);
  await expect(heroLabels.filter({ hasText: /^Validators/ })).toBeVisible();
  await expect(heroLabels.filter({ hasText: /^Miners \/ Validators/ })).toHaveCount(0);

  const momentum = page.locator("#momentum");
  const latestStake = momentum.locator(".mg-fact").filter({ hasText: "Latest daily stake" });
  await expect(latestStake.locator("dd")).toHaveText(/^42(?:\.0+)?τ$/);
  await expect(
    momentum.getByText(/2 daily stake snapshots from 2026-12-05 to 2026-12-11/),
  ).toBeVisible();
  expect(rootHistoryWindows).toContain("30d");
  await expect(momentum.getByText(/Alpha price|Emission per tempo/)).toHaveCount(0);
  await expect(momentum.getByRole("link", { name: "Candles", exact: true })).toHaveCount(0);
  expect(rootMarketReads).toEqual([]);
});

test("unknown health stays distinct from an unavailable health read", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 812 });
  const { state } = await fixture(page);
  state.healthFails = true;
  await enterDirectory(page, 1280);
  const directory = page.locator("section#directory");
  await expect(
    directory.getByText("Couldn't load subnet surface health", { exact: true }),
  ).toBeVisible();
  await selectFilter(page, 1280, "Surface health", "unknown");
  await expect(
    directory.getByText(/These filters need data that is currently unavailable/),
  ).toBeVisible();
  state.healthFails = false;
  state.emptyHealth = true;
  await directory.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(directory.locator("tbody > tr.mg-dt-row")).toHaveCount(2);
  await expect(await statusCells(page, "Health")).toHaveText(["unknown", "unknown"]);
});

test("blocked catalog rows retain unknown coverage and malformed refreshes keep the last evidence", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 812 });
  const { state } = await fixture(page);
  await enterDirectory(page, 1280);
  const directory = page.locator("section#directory");
  await expect(
    directory.getByText("API spec coverage is unknown for 1 indexed subnet.", { exact: true }),
  ).toBeVisible();
  // Assert the two statuses in UID order even as emission snapshots refresh.
  await directory.getByRole("button", { name: "UID", exact: true }).click();
  await expect(directory.locator("tbody tr").first().getByRole("link")).toHaveAttribute(
    "href",
    "/subnets/0",
  );
  await directory.getByRole("button", { name: / options$/ }).click();
  await page.getByRole("checkbox", { name: "API spec", exact: true }).check();
  await page.keyboard.press("Escape");
  await expect(await statusCells(page, "API spec")).toHaveText(["unknown", "yes"]);
  state.malformedCatalog = true;
  await page
    .getByRole("button", { name: /refresh/i })
    .first()
    .click();
  await expect(directory.getByText(/Previously loaded readings remain visible/)).toBeVisible();
  await expect(await statusCells(page, "API spec")).toHaveText(["unknown", "yes"]);
  state.malformedCatalog = false;
  state.noServices = true;
  await directory.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(await statusCells(page, "API spec")).toHaveText(["no", "yes"]);
  await expect(directory.getByText(/API spec coverage is unknown/)).toHaveCount(0);
});
