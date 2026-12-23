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
  test.use({ serviceWorkers: "block", hasTouch: true });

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
      let filtered: URLSearchParams | undefined;
      let unavailable = true;
      await page.route("**/api/v1/chain/subnet-changes*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const older = params.has("cursor");
        const selected = params.has("netuid");
        if (selected) {
          filtered = params;
          if (unavailable) {
            unavailable = false;
            await route.fulfill({ json: { ok: true, data: { count: null, entries: [] } } });
            return;
          }
        }
        const entries = selected
          ? []
          : older
            ? [{ netuid: 7, kind: "token_changed", block_number: 9200000, token_symbol: "B" }]
            : [{ ...identity, netuid: 19 }];
        await route.fulfill({
          json: {
            ok: true,
            data: {
              observed_block: 9722602,
              complete_from: 0,
              count: entries.length,
              total: selected ? 0 : 2,
              entries,
              next_cursor: selected || older ? null : "older",
            },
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
      const activity = page.locator("#churn");
      await activity.getByRole("radio", { name: "Churn", exact: true }).press("ArrowRight");
      await expect(activity.getByRole("radio", { name: "Changes" })).toBeChecked();
      await expect(activity).toContainText("SubnetIdentitySet · event 178");
      await expect(activity.locator('a[href="/subnets/19/registrations#timeline"]')).toBeVisible();
      await expect(activity.getByLabel("Date (UTC)")).toHaveCSS("color-scheme", theme);
      await capture("churn");
      await activity.getByRole("button", { name: "Older changes" }).click();
      await expect(page).toHaveURL(/pageKey=older/);
      await expect(activity).toContainText("First observed · exact block unknown");
      await expect(activity).toContainText("Token none → B");
      await activity.getByRole("button", { name: "Latest changes" }).click();
      await expect(activity).toContainText("Example Network");
      await activity.getByLabel("Change type").selectOption("owner_changed");
      await activity.getByLabel("Subnet number").fill("0");
      await activity.getByLabel("At or before block").fill("9718884");
      await activity.getByLabel("Date (UTC)").fill("2026-12-14");
      await activity.getByRole("button", { name: "Apply filters" }).press("Enter");
      await expect(activity.getByRole("alert")).toBeVisible();
      await expect(activity).not.toContainText("No changes on this page");
      expect(filtered?.get("netuid")).toBe("0");
      expect(filtered?.get("kind")).toBe("owner_changed");
      expect(filtered?.get("to_block")).toBe("9718884");
      expect(filtered?.get("since")).toBe("2026-12-14T00:00:00Z");
      expect(filtered?.get("until")).toBe("2026-12-14T23:59:59.999Z");
      expect(filtered?.has("cursor")).toBe(false);
      await expect(page).toHaveURL(/sn=0/);
      await page.setViewportSize({ width: 375, height: 812 });
      await activity.getByRole("button", { name: "Retry" }).tap();
      await expect(activity).toContainText("No changes on this page match the filters");
      await activity.getByRole("button", { name: "Clear filters" }).tap();
      await expect(activity).toContainText("Example Network");
      await expect(activity.getByLabel("Subnet number")).toHaveValue("");

      await gotoThroughRestart(page, "/subnets/19/registrations#timeline");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      await page.locator("#timeline").scrollIntoViewIfNeeded();
      await expect(page.locator("#timeline")).toContainText("Example Network");
      const timeline = page.locator("#timeline");
      await expect(timeline).toContainText("first observed at block 9,718,896");
      await expect(timeline).toContainText("1 entry · complete from block 0");
      await capture("timeline");
      await timeline.getByLabel("Change type").selectOption("registered");
      await expect(timeline).toContainText("No recorded changes match this filter");
      await timeline.getByLabel("Change type").selectOption("identity_changed");
      await expect(timeline).toContainText("Example Network");
    });
  }
});
