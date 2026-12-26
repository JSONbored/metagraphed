import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const ROUTE = "/blocks/8713384";

test.describe("rate-limited detail routes", () => {
  test.use({ serviceWorkers: "block" });

  test("direct block, extrinsic and event requests serve an HTTP 429 document", async ({
    page,
  }) => {
    for (const path of ["/blocks/429429429", "/extrinsics/429429429-0", "/events/429429429/0"]) {
      const response = await gotoThroughRestart(page, path);
      expect(response?.status(), path).toBe(429);
      expect(response?.headers()["retry-after"], path).toBe("60");
      expect(response?.headers()["cache-control"], path).toContain("no-store");
      await expect(page.getByRole("heading", { name: "Rate-limited" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Try again" })).toBeVisible();
    }
  });

  test("client navigation can retry a rate-limited block in the same document", async ({
    page,
  }) => {
    await gotoThroughRestart(page, "/events/8713384/320");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    let throttled = true;
    let blockRequests = 0;
    let documentLoads = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest() && new URL(request.url()).pathname === ROUTE) {
        documentLoads += 1;
      }
    });
    await page.route("**/api/v1/blocks/8713384", (route) => {
      blockRequests += 1;
      return throttled
        ? route.fulfill({
            status: 429,
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: false,
              error: { code: "data_rate_limited", message: "Rate-limited test response" },
            },
          })
        : route.continue();
    });

    await page.getByRole("link", { name: "#8,713,384", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${ROUTE}$`));
    const notice = page.getByRole("status").filter({ hasText: "Rate-limited while loading" });
    await expect(notice).toBeVisible();
    const beforeRetry = blockRequests;
    expect(beforeRetry).toBeGreaterThan(0);

    throttled = false;
    await notice.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(page.getByRole("heading", { name: "#8,713,384", level: 1 })).toBeVisible();
    await expect(notice).toHaveCount(0);
    expect(blockRequests).toBeGreaterThan(beforeRetry);
    expect(documentLoads).toBe(0);
  });
});

test.describe("block detail progressive technical record", () => {
  test("renders a truthful economic ledger and subnet links without viewport overflow", async ({
    page,
  }) => {
    for (const viewport of [
      { width: 375, height: 812 },
      { width: 768, height: 900 },
      { width: 1280, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await gotoThroughRestart(page, ROUTE);
      const ledger = page.getByRole("region", { name: "Value moved in this block." });
      await expect(ledger).toContainText("3.75τ");
      await expect(ledger).toContainText("$900");
      await expect(ledger.getByRole("link", { name: "SN19" })).toHaveAttribute(
        "href",
        "/subnets/19",
      );
      const dimensions = await page.evaluate(() => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
      }));
      expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
    }
  });

  test("keeps the entity and table geometry during a delayed mobile transition", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const fixture = await page.request.get("http://127.0.0.1:8081/api/v1/blocks/8713384");
    expect(fixture.ok()).toBe(true);
    const body = await fixture.body();
    const extrinsicsFixture = await page.request.get(
      "http://127.0.0.1:8081/api/v1/blocks/8713384/extrinsics?limit=100",
    );
    expect(extrinsicsFixture.ok()).toBe(true);
    const extrinsicsBody = await extrinsicsFixture.body();
    // Intent preloading can start the request before the click. Keep it
    // pending until the browser has actually measured the placeholder.
    let releaseHeader!: () => void;
    const headerReady = new Promise<void>((resolve) => {
      releaseHeader = resolve;
    });
    // Install both routes before hydration so even an early preload
    // must wait. The list and the detail have different URL shapes.
    const headerPath = /\/api\/v1\/blocks\/\d+(?:\?.*)?$/;
    const requested = new Set<string>();
    await page.route(headerPath, async (route) => {
      requested.add(new URL(route.request().url()).pathname);
      await headerReady;
      await route.fulfill({
        status: fixture.status(),
        contentType: fixture.headers()["content-type"] ?? "application/json",
        body,
      });
    });
    await page.route(/\/api\/v1\/blocks\/\d+\/extrinsics(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: extrinsicsFixture.status(),
        contentType: extrinsicsFixture.headers()["content-type"] ?? "application/json",
        body: extrinsicsBody,
      });
    });

    await gotoThroughRestart(page, "/chain/blocks");

    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);

    const target = page.locator("#blocks .mg-dt-rowlink").first();
    await expect(target).toBeVisible();
    const href = await target.getAttribute("href");
    expect(href).toMatch(/^\/blocks\/\d+$/);
    const blockNumber = href!.replace("/blocks/", "");
    const pending = page.getByRole("status", { name: "Loading block detail" });
    try {
      await page.locator(`#blocks .mg-dt-rowlink[href="${href}"]`).first().click();
      await expect.poll(() => requested.has(`/api/v1/blocks/${blockNumber}`)).toBe(true);
      await expect(pending).toBeVisible();
      // Placeholder geometry is deliberately hidden from the accessibility tree;
      // the outer live status is the single pending announcement.
      await expect(pending.locator("table")).toBeVisible();

      const layout = await pending
        .locator(".mg-dt-skeleton")
        .first()
        .evaluate((row) => {
          const lead = row.querySelector<HTMLElement>('[data-mobile-lead="true"]');
          return {
            viewport: window.innerWidth,
            document: document.documentElement.scrollWidth,
            leadDisplay: lead ? getComputedStyle(lead).display : null,
            leadColumn: lead ? getComputedStyle(lead).gridColumn : null,
          };
        });
      expect(layout.document).toBeLessThanOrEqual(layout.viewport);
      expect(layout.leadDisplay).toBe("flex");
      expect(layout.leadColumn).toBe("1 / -1");
    } finally {
      releaseHeader();
    }
    await expect(pending).toBeHidden();
  });

  test("recovers a newly visible block when decoded extrinsics catch up", async ({ page }) => {
    const extrinsicsFixture = await page.request.get(
      "http://127.0.0.1:8081/api/v1/blocks/8713384/extrinsics?limit=100",
    );
    expect(extrinsicsFixture.ok()).toBe(true);
    const extrinsicsBody = await extrinsicsFixture.body();
    let reads = 0;
    let releaseRetry: (() => void) | undefined;
    const retryReleased = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

    await page.route("**/api/v1/blocks/8713384/extrinsics*", async (route) => {
      reads += 1;
      if (reads === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            schema_version: 1,
            data: null,
            error: {
              code: "block_detail_unavailable",
              message: "Decoded detail is catching up",
            },
          }),
        });
        return;
      }
      await retryReleased;
      await route.fulfill({
        status: extrinsicsFixture.status(),
        contentType: extrinsicsFixture.headers()["content-type"] ?? "application/json",
        body: extrinsicsBody,
      });
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, ROUTE);

    const catchup = page.getByRole("status", {
      name: "Decoded block detail is catching up",
    });
    const ledger = page.getByRole("table", { name: /Extrinsics in this block/ });
    await expect(catchup).toBeVisible();
    await expect(catchup).toContainText("decoded extrinsics are catching up");
    await expect(catchup).toContainText("Attempt 1 of 6");
    await expect(ledger).toHaveAttribute("aria-busy", "true");
    expect(reads).toBeGreaterThanOrEqual(1);

    const dimensions = await catchup.evaluate(() => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);

    releaseRetry?.();
    await expect(catchup).toHaveCount(0);
    await expect(ledger).not.toHaveAttribute("aria-busy", "true");
    await expect(ledger.locator("tbody tr").first()).not.toHaveClass(/mg-dt-skeleton/);
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  test("loads the primary ledger first and starts forensic reads only when requested", async ({
    page,
  }) => {
    await gotoThroughRestart(page, ROUTE);
    // The button is in the server's HTML; a click before hydration is lost.
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await expect(page.getByRole("table", { name: /Extrinsics in this block/ })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Inspect decoded events", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("table", { name: /Events emitted/ })).toHaveCount(0);

    await page.getByRole("button", { name: "Inspect decoded events", exact: true }).click();
    await expect(page.getByRole("table", { name: /Events emitted/ })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Hide technical record", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  test("preserves the event composition and cadence instruments while deferred reads resolve", async ({
    page,
  }) => {
    let releaseReads: (() => void) | undefined;
    const readsReleased = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    await page.route("**/api/v1/blocks/8713384/chain-events", async (route) => {
      await readsReleased;
      await route.continue();
    });
    await page.route("**/api/v1/blocks?*", async (route) => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has("block_start")) {
        await route.continue();
        return;
      }
      await readsReleased;
      await route.continue();
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, ROUTE);
    await page.getByRole("button", { name: "Inspect decoded events", exact: true }).click();

    const composition = page.locator('[data-mg-composition][data-loading="true"]');
    const cadence = page.locator('[data-mg-line][data-loading="true"]');
    await expect(composition).toBeVisible();
    await expect(
      composition.getByRole("group", { name: "Events by pallet", exact: true }),
    ).toHaveAttribute("aria-busy", "true");
    await expect(cadence).toBeVisible();
    await expect(cadence.getByRole("group", { name: /Block cadence around/ })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await expect(page.getByRole("table", { name: /Events emitted/ })).toBeVisible();

    const dimensions = await page.locator("#block-technical-record").evaluate((record) => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
      width: record.getBoundingClientRect().width,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
    expect(dimensions.width).toBeGreaterThan(0);

    releaseReads?.();
    await expect(composition).toHaveCount(0);
    await expect(cadence).toHaveCount(0);
    await expect(page.locator('[data-mg-composition]:not([data-loading="true"])')).toBeVisible();
    await expect(page.locator('[data-mg-line]:not([data-loading="true"])')).toBeVisible();
  });
});
