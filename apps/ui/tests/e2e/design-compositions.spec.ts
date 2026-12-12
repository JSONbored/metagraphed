import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart";

for (const theme of ["light", "dark"] as const) {
  test(`design compositions keep examples reachable in ${theme} mode`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoThroughRestart(page, "/design/primitives");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const section = page.locator("#page-compositions");
    const links = section.getByRole("link");
    await expect(links).toHaveCount(4);
    await expect(links.nth(0)).toHaveAttribute("href", "/subnets");
    await expect(links.nth(1)).toHaveAttribute("href", "/subnets/7");
    await expect(links.nth(2)).toHaveAttribute("href", "/chain");
    await expect(links.nth(3)).toHaveAttribute("href", "/docs");

    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(section).toBeVisible();
      await links.first().focus();
      await expect(links.first()).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(links.nth(1)).toBeFocused();
      const bounds = await section.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, viewport: window.innerWidth };
      });
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport);
    }
  });
}
