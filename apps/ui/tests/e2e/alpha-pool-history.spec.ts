import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const amount = "9007199254740993";
const shares = "1234567890123456.00000000000000001";

test.describe("alpha pool history", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    test(`browse old pools and exact observations in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      const base = "**/api/v1/subnets/19/alpha-pools";
      await page.route(base, (route) =>
        route.fulfill({
          json: { ok: true, data: { pool_count: 0, pools: [] } },
        }),
      );
      let unavailable = true;
      const requested: (string | null)[] = [];
      await page.route(`${base}/${hotkey}/history*`, async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const before = params.get("before");
        requested.push(before);
        if (unavailable) {
          unavailable = false;
          await route.fulfill({ json: { ok: true, data: { epoch_count: null, history: [] } } });
          return;
        }
        const block = before === "101" ? 100 : before === "1000" ? 600 : 1000;
        await route.fulfill({
          json: {
            ok: true,
            data: {
              oldest_block: 100,
              newest_block: 1000,
              epoch_count: 1,
              next_before: block === 100 ? null : block,
              history: [
                {
                  block_number: block,
                  epoch_block: block - 8,
                  captured_at: "2026-12-13T10:17:00.000Z",
                  alpha: block === 600 ? null : amount,
                  shares: block === 600 ? null : shares,
                  alpha_per_share: block === 600 ? null : 7.2958,
                },
              ],
            },
          },
        });
      });
      await gotoThroughRestart(page, "/subnets/19#alpha-pools");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#alpha-pools");
      await section.scrollIntoViewIfNeeded();
      const lookup = section.getByText("Look up history by hotkey");
      await expect(lookup).toBeVisible();
      const capture = async (state: string) => {
        for (const width of [375, 768, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await section.evaluate((node) => node.scrollIntoView({ block: "center" }));
          await expect(section).toBeInViewport();
          const overflow = await section.evaluate((node) => node.scrollWidth - node.clientWidth);
          expect(overflow).toBeLessThanOrEqual(1);
          await page.screenshot({
            path: info.outputPath(`alpha-${state}-${theme}-${width}.png`),
            animations: "disabled",
          });
        }
      };
      await capture("closed");
      await lookup.press("Enter");
      const field = section.getByLabel("Pool hotkey");
      await field.fill("bad");
      await field.press("Enter");
      await expect(section).toContainText("Enter a valid Finney SS58 hotkey");
      expect(requested).toEqual([]);
      await field.fill(hotkey);
      await field.press("Enter");
      const history = section.getByRole("region", { name: "Pool epoch history" });
      await expect(history).toContainText("Pool history is unavailable");
      await history.getByRole("button", { name: "Retry" }).click();
      await history.locator("summary").first().press("Enter");
      await expect(history).toContainText(amount);
      await expect(history).toContainText(shares);
      await expect(history).toContainText("UTC");
      await expect(history.locator('a[href="/blocks/1000"]')).toBeVisible();
      await capture("expanded");
      await page.setViewportSize({ width: 375, height: 812 });
      await history.getByRole("button", { name: "Older epochs" }).tap();
      await expect(history).toContainText("No pool at this epoch");
      await history.getByRole("button", { name: "First record" }).tap();
      await expect(history).toContainText("Start of recorded subnet history");
      await expect(history).toContainText("Epoch 92");
      await history.getByRole("button", { name: "Newer epochs" }).tap();
      await expect(history).toContainText("Epoch 592");
      await history.getByRole("button", { name: "Latest" }).tap();
      await expect(history).toContainText("Epoch 992");
      expect(requested).toEqual([null, null, "1000", "101"]);
    });
  }
});
