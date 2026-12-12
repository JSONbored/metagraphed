import { expect, test, type Page } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const HOTKEY = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const NOMINATORS = `**/api/v1/validators/${HOTKEY}/nominators*`;

async function scrollSectionIntoView(page: Page, id: string) {
  await page.locator(`section#${id}`).evaluate((element) => {
    element.scrollIntoView({ block: "center" });
    window.dispatchEvent(new Event("scroll"));
  });
}

test.describe("Validator detail secondary query states", () => {
  test("defers movement evidence and omits unsupported capital-history and peer reads", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    let release: (() => void) | undefined;
    const continueReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    let nominatorReads = 0;
    let unsupportedReads = 0;
    await page.route(NOMINATORS, async (route) => {
      nominatorReads += 1;
      await continueReads;
      await route.continue();
    });
    for (const pattern of [
      `**/api/v1/validators/${HOTKEY}/history*`,
      "**/api/v1/validators/operators*",
    ]) {
      await page.route(pattern, async (route) => {
        unsupportedReads += 1;
        await route.continue();
      });
    }

    await gotoThroughRestart(page, `/validators/${HOTKEY}`);
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const nominators = page.getByRole("group", { name: "Nominators by stake moved" });
    await expect(nominators).toHaveAttribute("aria-busy", "true");
    expect(nominatorReads).toBe(0);
    await scrollSectionIntoView(page, "nominators");
    await expect.poll(() => nominatorReads, { timeout: 15_000 }).toBe(1);
    await expect(nominators.locator(".mg-rails-row--skeleton")).toHaveCount(10);
    await expect(page.getByText("Loading nominator movement · chain-direct")).toBeVisible();
    const completedRead = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith("/nominators"),
    );
    release?.();
    await completedRead;
    await expect(nominators).not.toHaveAttribute("aria-busy", "true");
    expect(unsupportedReads).toBe(0);
    await expect(page.locator("#momentum, #peers")).toHaveCount(0);
    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  });

  test("keeps failed movement evidence scoped and retryable", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    let failReads = true;
    await page.route(NOMINATORS, async (route) => {
      if (!failReads) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "fixture_failure", message: "Secondary record fixture failed" },
        }),
      });
    });
    await gotoThroughRestart(page, `/validators/${HOTKEY}`);
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await scrollSectionIntoView(page, "nominators");
    const error = page.locator("#nominators").getByRole("alert");
    await expect(error).toContainText("Couldn't load nominator movement", { timeout: 15_000 });
    await expect(page.getByText(/does not establish delegated principal/)).toBeVisible();
    failReads = false;
    await error.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(error).toHaveCount(0);
  });
});

test.describe("Validator basket holdings", () => {
  test.use({ hasTouch: true });

  test("reports a retired basket after the completed capture and prior history agree", async ({
    page,
  }) => {
    const capture = {
      finalized_block: "9699100",
      accepted_at: "2026-12-11T13:01:38Z",
      stale: false,
    };
    await page.route(`**/api/v1/validators/${HOTKEY}/basket/live`, (route) =>
      route.fulfill({
        json: {
          ok: true,
          data: {
            block_number: 9_699_210,
            summary: { nav_tao: "0", spot_nav_tao: "0", shares: "0", holdings: [] },
            pricing: null,
          },
          meta: {},
        },
      }),
    );
    await page.route(`**/api/v1/validators/${HOTKEY}/basket`, (route) =>
      route.fulfill({ json: { ok: true, data: { capture, basket: null, targets: [] }, meta: {} } }),
    );
    let releaseHistory: (() => void) | undefined;
    const historyArrival = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    await page.route(`**/api/v1/validators/${HOTKEY}/basket/history`, async (route) => {
      await historyArrival;
      await route.fulfill({
        json: {
          ok: true,
          data: { capture, coverage: { first_sample_block: "8766000" }, returns: [] },
          meta: {},
        },
      });
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, `/validators/${HOTKEY}`);
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await scrollSectionIntoView(page, "basket");
    const basket = page.locator("#basket");
    try {
      await expect(
        basket.getByText("No current basket was recorded at finalized block 9,699,100."),
      ).toBeVisible();
      await expect(basket.getByText("Spot NAV")).toHaveCount(0);
    } finally {
      releaseHistory?.();
    }
    await expect(
      basket.getByText(/Retired basket.*absent at finalized block 9,699,100/),
    ).toBeVisible();
    await expect(basket.getByRole("table")).toHaveCount(0);
  });

  test("opens exact holdings and lists additional reward targets in both themes at each width", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route(`**/api/v1/validators/${HOTKEY}/basket/live`, (route) =>
      route.fulfill({
        json: {
          ok: true,
          schema_version: 1,
          data: {
            block_number: 9_699_210,
            summary: {
              nav_tao: "130000000000000001",
              spot_nav_tao: "140774116426904167",
              holdings: [
                {
                  netuid: 7,
                  alpha: "1234567890123456789",
                  spot_tao: "140774116426904167",
                  realizable_tao: "130000000000000001",
                },
              ],
            },
          },
          meta: {},
        },
      }),
    );
    let targetArrival = Promise.resolve();
    await page.route(`**/api/v1/validators/${HOTKEY}/basket`, async (route) => {
      await targetArrival;
      await route.fulfill({
        json: {
          ok: true,
          data: {
            capture: { accepted_at: "2026-12-11T13:01:38Z", stale: true },
            basket: { targets_count: 2 },
            targets: [
              { netuid: 7, weight: 32_767 },
              { netuid: 19, weight: 32_768 },
            ],
          },
          meta: {},
        },
      });
    });
    await page.setViewportSize({ width: 375, height: 812 });
    const path = `/validators/${HOTKEY}`;
    await gotoThroughRestart(page, path);
    const basket = page.locator("#basket");
    const table = basket.getByRole("table", { name: /Basket holdings/ });
    const targets = basket.getByRole("table", { name: /Additional future reward targets/ });
    const disclosure = table.getByRole("button", { name: "Expand row", exact: true });
    const alpha = table.getByText("1234567890.123456789 α", { exact: true });
    const spot = table.getByText("140774116.426904167τ", { exact: true });
    const realizable = table.getByText("130000000.000000001τ", { exact: true });
    for (const theme of ["dark", "light"] as const) {
      let releaseTargets: (() => void) | undefined;
      targetArrival = new Promise<void>((resolve) => {
        releaseTargets = resolve;
      });
      await page.evaluate((value) => localStorage.setItem("mg-theme", value), theme);
      await gotoThroughRestart(page, path);
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.setViewportSize({ width: 375, height: 900 });
      await scrollSectionIntoView(page, "basket");
      const targetHeading = table.getByRole("columnheader", { name: "Target (reward direction)" });
      try {
        await expect(disclosure).toBeVisible();
        await expect(
          basket.getByRole("table", { name: /Loading target allocation/ }),
        ).toBeVisible();
        await expect(targetHeading).toHaveCount(0);
        await disclosure.tap();
        await expect(alpha).toBeVisible();
      } finally {
        releaseTargets?.();
      }
      await expect(basket.getByText(/target capture accepted .* \(stale\)/)).toBeVisible();
      await expect(targetHeading).toBeVisible();
      await expect(alpha).toBeVisible();
      await table.getByRole("button", { name: "Collapse row", exact: true }).press("Space");
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(
          basket.locator(".mg-fact").filter({ hasText: "Spot NAV" }).locator(".mg-fact-value"),
        ).toHaveText("140.77Mτ");
        await expect(
          basket
            .locator(".mg-fact")
            .filter({ hasText: "Realizable NAV" })
            .locator(".mg-fact-value"),
        ).toHaveText("130.00Mτ");
        await expect(disclosure).toBeVisible();
        if (width === 375) {
          await disclosure.tap();
        } else {
          await disclosure.press("Enter");
        }
        await expect(alpha).toBeVisible();
        await expect(spot).toBeVisible();
        await expect(realizable).toBeVisible();
        await expect(table.getByRole("link", { name: "SN7", exact: true })).toHaveAttribute(
          "href",
          "/subnets/7",
        );
        await expect(table.getByRole("link", { name: "SN19", exact: true })).toHaveCount(0);
        await expect(table.getByText("50.0%", { exact: true })).toBeVisible();
        await expect(targets.getByRole("link", { name: "SN7", exact: true })).toHaveCount(0);
        await expect(targets.getByRole("link", { name: "SN19", exact: true })).toHaveAttribute(
          "href",
          "/subnets/19",
        );
        await expect(targets.getByText("50.0%", { exact: true })).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        await table.getByRole("button", { name: "Collapse row", exact: true }).press("Space");
        await expect(alpha).toHaveCount(0);
      }
    }
  });
});
