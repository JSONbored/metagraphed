import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

test.describe("Command palette intent preload", () => {
  test("keeps the palette out of startup, then warms it before a mobile search tap", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    const paletteLoads = new Set<string>();
    page.on("request", (request) => {
      if (request.url().includes("/assets/command-palette-body-")) {
        paletteLoads.add(request.url());
      }
    });

    await gotoThroughRestart(page, "/subnets");
    expect(paletteLoads.size, "the optional search body stays out of first paint").toBe(0);

    const trigger = page.getByRole("button", { name: "Open search" });
    await trigger.hover();
    await expect.poll(() => paletteLoads.size).toBe(1);

    await trigger.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(paletteLoads.size, "opening joins the reader-intent preload").toBe(1);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("does not report an index outage as a zero-result search", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    let indexAvailable = false;
    await page.route("**/api/v1/search-index*", async (route) => {
      if (!indexAvailable) {
        await route.fulfill({ status: 503, body: "registry search unavailable" });
        return;
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data: [] }),
      });
    });

    await gotoThroughRestart(page, "/subnets");
    await page.getByRole("button", { name: "Open search" }).click();
    const palette = page.getByRole("dialog");
    await expect(palette).toBeVisible();
    await palette
      .getByPlaceholder("Search subnets, surfaces, endpoints, providers, docs…")
      .fill("zzzx");

    await expect(
      palette
        .getByRole("status")
        .filter({ hasText: "Registry suggestions are temporarily unavailable." }),
    ).toBeVisible();
    await expect(palette.getByText('No matches for "zzzx"')).toBeHidden();

    indexAvailable = true;
    await palette.getByRole("button", { name: "Retry" }).click();
    await expect(palette.getByText('No matches for "zzzx"')).toBeVisible();
  });

  test("keeps direct links and explains slow search and mistyped wallets", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    let releaseIndex: (() => void) | undefined;
    const firstQuery = new Promise<void>((resolve) => {
      releaseIndex = resolve;
    });
    await page.route("**/api/v1/search-index?*", async (route) => {
      if (new URL(route.request().url()).searchParams.get("q") === "9699210") await firstQuery;
      await route.fulfill({ json: { ok: true, data: [] } });
    });
    await page.route("**/api/v1/search/semantic?*", (route) =>
      route.fulfill({ json: { ok: true, data: { results: [] } } }),
    );

    await gotoThroughRestart(page, "/subnets");
    await page.getByRole("button", { name: "Open search" }).click();
    const palette = page.getByRole("dialog");
    const input = palette.getByPlaceholder("Search subnets, surfaces, endpoints, providers, docs…");
    await input.fill("9699210");
    const slowNotice = palette.getByText(/^Still searching\./);
    try {
      await expect(palette.getByRole("option", { name: /^Block #9699210/ })).toBeVisible();
      await expect(slowNotice).toBeVisible({ timeout: 10_000 });
    } finally {
      releaseIndex?.();
    }
    await expect(slowNotice).toBeHidden();

    await input.fill("5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5v");
    await expect(palette.getByText(/its checksum does not match/)).toBeVisible();
    await expect(palette.getByRole("option", { name: /^Account 5E2LP6En/ })).toHaveCount(0);

    await input.fill("C976DD456EFE68DCD69FDEED5A77A247D2517CF81DB19EC168B360A8F61202B4");
    await expect(palette.getByRole("option", { name: /^Block 0xc976dd/ })).toBeVisible();
    await expect(palette.getByRole("option", { name: /^Extrinsic 0xc976dd/ })).toBeVisible();

    await input.fill("0xC976DD");
    await expect(palette.getByRole("option", { name: /^Block 0xc976dd .*partial/ })).toBeVisible();
    await expect(palette.getByRole("option", { name: /^Extrinsic 0xc976dd/ })).toHaveCount(0);
  });
});
