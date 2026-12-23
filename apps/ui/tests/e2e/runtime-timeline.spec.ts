import { expect, test, type Page } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const open = async (page: Page, path: string) => {
  const response = await gotoThroughRestart(page, path);
  await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
  return response;
};
const marks = (page: Page) => page.getByRole("group", { name: /Runtime upgrades by date/ });

test("the timeline shows every version and opens the newest", async ({ page }) => {
  await open(page, "/chain/runtime");
  await expect(page.getByRole("heading", { name: "Runtime upgrades", level: 1 })).toBeVisible();
  await expect(marks(page).locator("[data-spec]")).toHaveCount(199);
  await expect(marks(page).locator('[aria-current="true"]')).toHaveAttribute("data-spec", "602");
  await expect(page.locator("section#version")).toContainText("redeem_basket");
  await expect(page.locator("section#changes")).toContainText("SubtensorModule.redeem_basket");
});

test("a version has its own address, and an unknown one is not found", async ({ page }) => {
  await open(page, "/chain/runtime/602");
  await expect(page).toHaveTitle("Bittensor runtime 602 — Metagraphed");
  await expect(
    page.locator("section#version").getByRole("link", { name: "9,781,144" }),
  ).toHaveAttribute("href", "/blocks/9781144");
  const missing = await gotoThroughRestart(page, "/chain/runtime/not-a-spec");
  expect(missing?.status()).toBe(404);
});

test("the arrow keys walk the versions and Enter opens one in place", async ({ page }) => {
  await page.route("**/api/v1/runtime/601", (route) =>
    route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: {
        ok: true,
        data: {
          version: {
            spec_version: 601,
            block_number: 9773892,
            observed_at: "2026-12-21T00:00:00Z",
            next_spec_version: 602,
            notes_status: "reviewed",
            notes: [{ audiences: ["users"], text: "A fixture note for 601." }],
            comparison: { status: "pending", changes: null },
          },
        },
      },
    }),
  );
  await open(page, "/chain/runtime");
  const box = page.getByPlaceholder("Spec, pallet or word");
  await box.fill("60");
  const newest = marks(page).locator('[data-spec="602"]');
  await newest.focus();
  await page.keyboard.press("ArrowLeft");
  const focused = marks(page).locator('[data-spec="601"]');
  await expect(focused).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/chain\/runtime\/601$/);
  await expect(page.locator("section#version")).toContainText("A fixture note for 601.");
  await expect(page.locator("section#changes")).toContainText("Not yet compared");
  // The chart stayed mounted, so the reader keeps their place and their search.
  await expect(box).toHaveValue("60");
  await expect(focused).toBeFocused();
  await expect(focused).toHaveAttribute("aria-current", "page");
});

test("search narrows the chart and the list by spec and by pallet", async ({ page }) => {
  await open(page, "/chain/runtime");
  const box = page.getByPlaceholder("Spec, pallet or word");
  await box.fill("60");
  await expect(marks(page)).toHaveAccessibleName(/, 3 shown/);
  await box.fill("MevShield");
  await expect(marks(page)).toHaveAccessibleName(/, 2 shown/);
  await expect(page.locator("section#upgrades tbody tr")).toHaveCount(2);
});

test("a phone shows the whole chart without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, "/chain/runtime/602");
  await expect(marks(page).locator('[data-spec="101"]')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
