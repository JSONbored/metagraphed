import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

test.describe("homepage secondary analytics", () => {
  test("keeps global search and a working MCP install handoff in the first viewport", async ({
    context,
    page,
  }) => {
    let blockFeedRequests = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v1/blocks" && url.searchParams.get("limit") === "12") {
        blockFeedRequests += 1;
      }
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoThroughRestart(page, "/");

    const preload = page.locator('link[rel="preload"][as="fetch"]');
    await expect(preload).toHaveAttribute("media", "(min-width: 640px)");
    await expect(preload).toHaveAttribute("type", "application/json");
    await expect(page.locator("a.mg-live-block").first()).toBeVisible();
    await expect.poll(() => blockFeedRequests).toBe(1);

    await expect(page.getByRole("combobox", { name: "Search the registry" })).toBeVisible();
    await expect(page.getByText("Free sign-in required.", { exact: true })).toBeVisible();

    // Stable selector: the button's accessible name intentionally changes to
    // "Copied" for 1.4s, so a role locator filtered by its old name would
    // stop matching at the exact moment this assertion needs to observe it.
    const copy = page.locator(".mg-home-mcp-command");
    await expect(copy).toHaveAccessibleName("Copy Install");
    await expect(copy).toContainText(
      "claude mcp add --transport http metagraphed https://api.metagraph.sh/mcp",
    );
    await copy.click();
    await expect(copy).toHaveAccessibleName("Copied");
    await expect(page.getByText("Install copied to clipboard")).toBeAttached();
  });

  test("keeps numeric destinations during a search outage and retries the failed reads", async ({
    page,
  }) => {
    const unavailable = {
      status: 503,
      json: { ok: false, error: { code: "unavailable", message: "Search is unavailable" } },
    };
    let resolveReads = 0;
    let indexReads = 0;
    let finishFirstResolve: (() => void) | undefined;
    const firstResolve = new Promise<void>((resolve) => {
      finishFirstResolve = resolve;
    });
    await page.route("**/api/v1/search/semantic?*", (route) => route.fulfill(unavailable));
    await page.route("**/api/v1/search/resolve?*", async (route) => {
      resolveReads += 1;
      if (resolveReads === 1) await firstResolve;
      return route.fulfill(
        resolveReads === 1
          ? unavailable
          : {
              json: {
                ok: true,
                data: {
                  matches: [
                    { kind: "subnet", value: "19", ui_path: "/subnets/19" },
                    { kind: "block", value: "19", ui_path: "/blocks/19" },
                  ],
                },
              },
            },
      );
    });
    await page.route("**/api/v1/search-index?*", (route) => {
      indexReads += 1;
      return route.fulfill(
        indexReads === 1
          ? unavailable
          : {
              json: {
                ok: true,
                data: [{ id: "subnet:19", kind: "subnet", netuid: 19, title: "Indexed subnet" }],
              },
            },
      );
    });

    await gotoThroughRestart(page, "/");
    const searchBox = page.locator(".mg-search-box--landing");
    const submit = searchBox.getByRole("button", { name: "Search", exact: true });
    const slowNotice = searchBox.getByText(/^Still searching\./);
    await searchBox.getByRole("textbox", { name: "Search the subnet registry" }).fill("19");
    await submit.click();
    try {
      await expect(searchBox.locator('a[href="/subnets/19"]')).toBeVisible();
      await expect(searchBox.locator('a[href="/blocks/19"]')).toBeVisible();
      await expect(slowNotice).toBeVisible({ timeout: 10_000 });
    } finally {
      finishFirstResolve?.();
    }
    await expect(slowNotice).toBeHidden();
    await expect(searchBox.getByRole("alert")).toContainText("Search is unavailable");

    await submit.click();
    await expect(searchBox.getByRole("link", { name: /Indexed subnet/ })).toBeVisible();
    await expect.poll(() => resolveReads).toBe(2);
    expect(indexReads).toBe(2);
  });

  test("offers the same explicit chain destinations in the homepage and header searches", async ({
    page,
  }) => {
    const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
    const evmAddress = "0x1234567890abcdef1234567890abcdef12345678";
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route("**/api/v1/search-index?*", (route) =>
      route.fulfill({ json: { ok: true, data: [] } }),
    );
    await page.route("**/api/v1/search/resolve?*", (route) => {
      const query = new URL(route.request().url()).searchParams.get("q");
      return route.fulfill(
        query === evmAddress
          ? {
              json: {
                ok: true,
                data: {
                  matches: [
                    {
                      kind: "evm-account",
                      value: evmAddress,
                      ui_path: `/accounts?h160=${evmAddress}`,
                    },
                  ],
                },
              },
            }
          : { status: 503 },
      );
    });
    await page.route("**/api/v1/search/semantic?*", (route) => route.fulfill({ status: 503 }));
    await gotoThroughRestart(page, "/");

    const header = page.getByRole("combobox", { name: "Search the registry" });
    const searchBox = page.locator(".mg-search-box--landing");
    const home = searchBox.getByRole("textbox", { name: "Search the subnet registry" });
    for (const [query, label, href] of [
      ["9699210", /^Block #9699210/, "/blocks/9699210"],
      [hotkey, /^Account 5E2LP6En/, `/accounts/${hotkey}`],
      ["SN19", /^Subnet 19/, "/subnets/19"],
      ["9699210-2", /^Extrinsic 9699210-2/, "/extrinsics/9699210-2"],
      [`validator ${hotkey}`, /^Validator 5E2LP6En/, `/validators/${hotkey}`],
    ] as const) {
      await header.fill(query);
      await expect(page.getByRole("option", { name: label })).toBeVisible();
      await header.press("Escape");
      await home.fill(query);
      await searchBox.getByRole("button", { name: "Search", exact: true }).click();
      await expect(searchBox.locator(`a[href="${href}"]`)).toBeVisible();
    }

    const hash = "c976dd456efe68dcd69fdeed5a77a247d2517cf81db19ec168b360a8f61202b4";
    const bareHash = hash.toUpperCase();
    for (const query of [bareHash, `0x${bareHash}`]) {
      await header.fill(query);
      await expect(page.getByRole("option", { name: /^Block 0xc976dd/ })).toBeVisible();
      await expect(page.getByRole("option", { name: /^Extrinsic 0xc976dd/ })).toBeVisible();
      await header.press("Escape");
      await home.fill(query);
      await searchBox.getByRole("button", { name: "Search", exact: true }).click();
      await expect(searchBox.locator(`a[href="/blocks/0x${hash}"]`)).toBeVisible();
      await expect(searchBox.locator(`a[href="/extrinsics/0x${hash}"]`)).toBeVisible();
    }

    await home.fill("0xC976DD");
    await searchBox.getByRole("button", { name: "Search", exact: true }).click();
    await expect(searchBox.locator('a[href="/blocks/0xc976dd"]')).toBeVisible();
    await expect(searchBox.locator('a[href^="/extrinsics/"]')).toHaveCount(0);

    await home.fill(evmAddress);
    await searchBox.getByRole("button", { name: "Search", exact: true }).click();
    await expect(searchBox.locator(`a[href="/accounts?h160=${evmAddress}"]`)).toBeVisible();

    await header.fill(`validator ${hotkey}`);
    await page.getByRole("option", { name: /^Validator 5E2LP6En/ }).click();
    await expect(page).toHaveURL(new RegExp(`/validators/${hotkey}$`));
  });

  test("keeps the three lower instruments structured during delayed mobile reads", async ({
    page,
  }) => {
    let blockFeedRequests = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v1/blocks" && url.searchParams.get("limit") === "12") {
        blockFeedRequests += 1;
      }
    });
    let releaseReads: (() => void) | undefined;
    const readsReleased = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    for (const path of [
      "**/api/v1/subnets/movers*",
      "**/api/v1/chain/activity*",
      "**/api/v1/health/trends*",
    ]) {
      await page.route(path, async (route) => {
        await readsReleased;
        await route.continue();
      });
    }

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, "/");
    expect(blockFeedRequests).toBe(0);

    const emission = page.getByRole("group", {
      name: "Subnet daily alpha gains over the 30d comparison",
      exact: true,
    });
    const activity = page.locator("#home-chain .mg-line-plot");
    const health = page.getByRole("group", {
      name: "The ten lowest subnet uptimes over 7 days",
      exact: true,
    });
    for (const instrument of [emission, activity, health]) {
      await expect(instrument).toHaveAttribute("aria-busy", "true");
    }
    await expect(
      page.getByText("Loading 30d emission comparison · chain-derived snapshots"),
    ).toBeVisible();
    await expect(
      page.getByText("Loading complete-day chain activity · indexed chain data"),
    ).toBeVisible();
    await expect(page.getByText("Loading 7d surface health · live prober")).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);

    releaseReads?.();
    for (const instrument of [emission, activity, health]) {
      await expect(instrument).not.toHaveAttribute("aria-busy", "true");
    }
  });

  test("keeps live readings legible and redraws the selected chain metric", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await gotoThroughRestart(page, "/");

    const economicReading = page.locator(".mg-live-block-value").first();
    await expect(economicReading).toBeVisible();
    await expect(economicReading).toHaveCSS("font-size", "13px");
    await expect(page.locator(".mg-home-pulse-head > span")).toHaveCSS("font-size", "13px");
    const valueLayout = await economicReading.evaluate((element) => {
      const styles = getComputedStyle(element);
      return {
        overflow: styles.overflow,
        textOverflow: styles.textOverflow,
        whiteSpace: styles.whiteSpace,
      };
    });
    expect(valueLayout).toEqual({
      overflow: "visible",
      textOverflow: "clip",
      whiteSpace: "normal",
    });

    await expect(page.getByText("Emission gains", { exact: true })).toBeVisible();
    await expect(page.getByText("Gain α", { exact: true })).toBeVisible();

    await page.getByRole("radio", { name: "Blocks", exact: true }).click();
    const chart = page.locator("#home-chain");
    await expect(chart).toHaveAttribute("data-animate", "true");
    const activePath = chart.locator(".mg-line-active");
    await expect(activePath).toHaveAttribute("pathLength", "1");
    expect(
      await activePath.evaluate((element) => getComputedStyle(element).animationName),
    ).toContain("mg-line-draw");

    const separation = await chart.evaluate((element) => {
      const range = element.querySelector(".mg-line-range")?.getBoundingClientRect();
      const plot = element.querySelector(".mg-line-plot")?.getBoundingClientRect();
      return range && plot ? plot.top - range.bottom : -1;
    });
    expect(separation).toBeGreaterThanOrEqual(20);
  });
});
