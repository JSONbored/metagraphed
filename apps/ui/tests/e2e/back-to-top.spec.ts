import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

for (const width of [375, 1280]) {
  test(`Back to top floats over a scrolled page at ${width}px`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 800 });
    await gotoThroughRestart(page, "/subnets");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const button = page.locator('button[aria-label="Back to top"]');
    await expect(button).toHaveAttribute("aria-hidden", "true");
    await page.evaluate(() => window.scrollTo(0, 1200));
    await expect(button).toHaveAttribute("aria-hidden", "false");
    await expect(button).toHaveCSS("position", "fixed");
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(width - (box.x + box.width)).toBeLessThanOrEqual(48);
    expect(800 - (box.y + box.height)).toBeLessThanOrEqual(48);
    await page.screenshot({ path: info.outputPath(`back-to-top-${width}.png`) });
    await button.click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  });
}
