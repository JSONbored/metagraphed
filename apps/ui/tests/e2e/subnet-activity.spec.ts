import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const identity = {
  kind: "identity_changed",
  block_number: 9718884,
  registered_at_block: 9685809,
  block_exact: true,
  event_method: "SubnetIdentitySet",
  event_index: 178,
  first_observed_block: 9718896,
  observed_at: "2026-12-14T06:48:36.000Z",
  changes: [{ field: "subnet_name", from: null, to: "Example Network" }],
};

test.describe("subnet activity", () => {
  test.use({ serviceWorkers: "block" });

  for (const theme of ["light", "dark"]) {
    test(`directory and timeline stay within the viewport in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route("**/api/v1/subnets/19/timeline*", async (route) => {
        await route.fulfill({
          json: {
            ok: true,
            data: { entry_count: 1, complete_from: 0, walked: true, entries: [identity] },
          },
        });
      });
      const capture = async (id: string) => {
        const section = page.locator(`#${id}`);
        for (const width of [375, 768, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await section.evaluate((node) => node.scrollIntoView({ block: "center" }));
          await expect(section).toBeInViewport();
          const overflow = await section.evaluate((node) => node.scrollWidth - node.clientWidth);
          expect(overflow).toBeLessThanOrEqual(1);
          await page.screenshot({
            path: info.outputPath(`${id}-${theme}-${width}.png`),
            animations: "disabled",
          });
        }
      };
      await gotoThroughRestart(page, "/subnets#churn");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.locator("#churn").scrollIntoViewIfNeeded();
      await expect(page.locator("#churn .mg-section-note")).not.toContainText("loading");
      await capture("churn");

      await gotoThroughRestart(page, "/subnets/19#timeline");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      await page.locator("#timeline").scrollIntoViewIfNeeded();
      await expect(page.locator("#timeline")).toContainText("Example Network");
      await capture("timeline");
    });
  }
});
