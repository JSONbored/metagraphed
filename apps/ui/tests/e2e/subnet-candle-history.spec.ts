import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart";

test.describe("Subnet candle history", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const width of [375, 768, 1280]) {
    for (const theme of ["light", "dark"]) {
      test(`crosses a gap and jumps to a UTC date at ${width}px in ${theme}`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 812 });
        await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
        await page.emulateMedia({ reducedMotion: "reduce" });
        const older = "2026-10-16T00:00:00.000Z";
        const first = "2026-10-13T00:00:00.000Z";
        const requested: (string | null)[] = [];
        await page.route("**/api/v1/subnets/7/ohlc?*", (route) => {
          const params = new URL(route.request().url()).searchParams;
          const before = params.get("before");
          requested.push(before);
          const time = Date.parse(before || "2026-10-19T00:00:00.000Z") - 300000;
          const candle = {
            bucket_start: time,
            bucket_start_iso: new Date(time).toISOString(),
            open: 0.1,
            high: 0.3,
            low: 0.1,
            close: 0.2,
            volume_tao: 3,
            volume_alpha: 20,
            event_count: 2,
          };
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                schema_version: 1,
                netuid: 7,
                interval: "5m",
                candles: before ? [] : [candle],
                candle_count: before ? 0 : 1,
                window_truncated: !!before && before <= first,
                coverage_from: "2026-10-12T00:00:00.000Z",
                coverage_until: "2026-10-19T00:00:00.000Z",
                next_before: before === older ? first : before ? null : older,
              },
              meta: {},
            },
          });
        });
        await gotoThroughRestart(page, "/subnets/7/chart?interval=5m&range=3d");
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        // A server-rendered candle page can already be fresh at hydration.
        // Refresh through the browser fixture before following its gap cursor.
        await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
        await page.getByRole("button", { name: "refresh", exact: true }).click();
        await expect.poll(() => requested.includes(null)).toBe(true);
        await expect(page.getByText("1 5m candle", { exact: true })).toBeVisible();
        const next = page.getByRole("button", { name: "Older candles" });
        await next.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByText(`Before ${older}`)).toBeVisible();
        await expect(page.locator("#price")).toContainText("No stake or unstake traded");
        expect(requested).toContain(older);
        const price = page.locator("#price");
        expect(await price.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
          1,
        );
        await info.attach(`candle-page-${width}-${theme}`, {
          body: await price.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        });
        await next.tap();
        await expect(page.locator("#price")).toContainText("Trade activity is unknown");
        await expect(next).toHaveCount(0);
        await page.getByLabel("Through date (UTC)").fill("2024-07-14");
        await page.getByRole("button", { name: "Go to date" }).click();
        await expect.poll(() => requested.includes("2024-07-15T00:00:00.000Z")).toBe(true);
        const params = new URL(page.url()).searchParams;
        expect(params.get("interval")).toBe("5m");
        expect(params.get("range")).toBe("3d");
        expect(params.get("before")).toBe("2024-07-15T00:00:00.000Z");
        await expect(price).toContainText("Trade activity is unknown");
        await expect(next).toHaveCount(0);
        await page.getByRole("button", { name: "Latest", exact: true }).click();
        await expect(page.getByRole("button", { name: "Latest", exact: true })).toHaveCount(0);
        expect(new URL(page.url()).searchParams.has("before")).toBe(false);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      });
    }
  }
});
