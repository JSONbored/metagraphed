import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart";

const ss58 = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const route = `/accounts/${ss58}#flow`;
const history = `**/api/v1/accounts/${ss58}/balance/history*`;
const opening = {
  day: "2026-09-01",
  source_day: "2026-08-15",
  block_number: 9200000,
  carried: true,
  free_rao: "9007199254740993",
  free_tao: 9007199.254740993,
  reserved_rao: "7",
  reserved_tao: 0.000000007,
  frozen_rao: "11",
  frozen_tao: 0.000000011,
  total_rao: "9007199254741000",
  total_tao: 9007199.254741,
};
const zero = {
  day: "2026-11-30",
  source_day: "2026-11-30",
  block_number: 9500000,
  carried: false,
  free_rao: "0",
  free_tao: 0,
  reserved_rao: "0",
  reserved_tao: 0,
  frozen_rao: "0",
  frozen_tao: 0,
  total_rao: "0",
  total_tao: 0,
};
const source = { ...opening, day: opening.source_day, carried: false };
const genesis = {
  block_number: 0,
  block_hash: "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03",
  balance: {
    free_rao: "9007199254740999",
    reserved_rao: "3",
    total_rao: "9007199254741002",
    misc_frozen_rao: "41",
    fee_frozen_rao: "17",
  },
};
const pageData = {
  ss58,
  window: "90d",
  since: "2026-09-01",
  through: "2026-11-30",
  next_before: "2026-08-16",
  account_first_day: "2026-08-15",
  account_last_day: "2026-11-30",
  captured_from: "2026-07-01",
  window_truncated: null,
  point_count: 2,
  points: [opening, zero],
};

test.describe("account balance pages", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    test(`exact UTC balances in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route(history, (request) => {
        const params = new URL(request.request().url()).searchParams;
        const older = params.get("before") === pageData.next_before;
        const wide = params.get("window") === "180d" && !params.has("before");
        const data = older
          ? {
              ...pageData,
              since: "2026-05-17",
              through: "2026-08-15",
              next_before: null,
              window_truncated: true,
              point_count: 1,
              points: [source],
            }
          : wide
            ? {
                ...pageData,
                window: "180d",
                since: "2026-06-03",
                next_before: null,
                window_truncated: true,
                points: [source, zero],
              }
            : pageData;
        return request.fulfill({ json: { ok: true, data: { ...data, genesis } } });
      });
      await gotoThroughRestart(page, route);
      const chart = page.getByRole("region", { name: "Balance by day", exact: true });
      await expect(chart).toContainText("Opening balance carried from 2026-08-15");
      await expect(chart).not.toContainText("balance unknown");
      await expect(chart).toContainText("the chart carries forward the last known balance");
      await expect(chart.locator(".mg-line-active")).toHaveAttribute(
        "d",
        /^M[\d.]+ [\d.]+ h0 H[\d.]+ V[\d.]+$/,
      );
      await expect(chart).toContainText("0 TAO · Free plus reserved at 2026-11-30");
      await chart.getByText("Balance at genesis", { exact: true }).press("Enter");
      await expect(chart.locator('a[href="/blocks/0"]')).toBeVisible();
      await expect(chart.getByText("9007199254741002 rao")).toBeVisible();
      await expect(chart.getByText("41 rao", { exact: true })).toBeVisible();
      await expect(chart.getByText("17 rao", { exact: true })).toBeVisible();
      await chart.getByText("Exact balances and source blocks", { exact: true }).tap();
      await expect(chart.getByText("9007199254740993 rao")).toBeVisible();
      await expect(chart.getByText("9007199254741000 rao")).toBeVisible();
      await expect(chart.locator('a[href="/blocks/9200000"]')).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await chart.screenshot({
          style: ".mg-header, .mg-section-nav { position: static !important; }",
          path: info.outputPath(`balance-history-${theme}-${width}.png`),
          animations: "disabled",
        });
        const layout = await chart.evaluate((node) => {
          const right = node.getBoundingClientRect().right;
          const outside = Array.from(node.querySelectorAll("*"))
            .filter((child) => child.getBoundingClientRect().right > right + 1)
            .map((child) => child.getAttribute("class") ?? child.tagName);
          return { overflow: node.scrollWidth - node.clientWidth, outside };
        });
        expect(layout.overflow, JSON.stringify({ width, ...layout })).toBeLessThanOrEqual(1);
      }
      const older = chart.getByRole("button", { name: "Older balances" });
      await older.tap();
      await expect(chart).toContainText("2026-05-17 to 2026-08-15 UTC");
      await expect(chart).toContainText("Earliest daily record across all accounts · 2026-07-01");
      await expect(chart).toContainText("balance unknown before 2026-08-15");
      await expect(chart).not.toContainText("the chart carries forward");
      await expect(chart).not.toContainText("carried from");
      await expect(older).toBeDisabled();
      await chart.getByRole("button", { name: "Newer balances" }).press("Enter");
      await expect(chart).toContainText("2026-09-01 to 2026-11-30 UTC");
      await older.tap();
      await expect(chart).toContainText("2026-05-17 to 2026-08-15 UTC");
      await chart.getByRole("radio", { name: "180d" }).tap();
      await expect(chart).toContainText("2026-06-03 to 2026-11-30 UTC");
      await expect(chart.getByRole("button", { name: "Newer balances" })).toHaveCount(0);
    });
  }

  test("older accounts expose both historical locks separately", async ({ page }) => {
    const old = {
      ...source,
      day: "2024-05-21",
      source_day: "2024-05-21",
      block_number: 3008749,
      frozen_rao: null,
      frozen_tao: null,
      misc_frozen_rao: "18446744073709551615",
      fee_frozen_rao: "101",
    };
    const data = {
      ...pageData,
      since: "2024-02-21",
      through: old.day,
      account_first_day: old.day,
      account_last_day: old.day,
      captured_from: old.day,
      next_before: null,
      window_truncated: true,
      points: [old],
      point_count: 1,
    };
    await page.route(history, (request) => request.fulfill({ json: { ok: true, data } }));
    await gotoThroughRestart(page, route);
    const chart = page.getByRole("region", { name: "Balance by day", exact: true });
    await chart.locator("summary").press("Enter");
    await expect(chart.getByText("Miscellaneous lock")).toBeVisible();
    await expect(chart.getByText("18446744073709551615 rao")).toBeVisible();
    await expect(chart.getByText("Fee lock")).toBeVisible();
    await expect(chart.getByText("101 rao")).toBeVisible();
    await expect(chart.getByText("Frozen", { exact: true })).toHaveCount(0);
  });

  test("a later first point leaves the opening unknown within the stored range", async ({
    page,
  }) => {
    const data = {
      ...pageData,
      account_first_day: zero.day,
      next_before: null,
      points: [zero],
      point_count: 1,
    };
    await page.route(history, (request) => request.fulfill({ json: { ok: true, data } }));
    await gotoThroughRestart(page, route);
    const chart = page.getByRole("region", { name: "Balance by day", exact: true });
    await expect(chart).toContainText("balance unknown before 2026-11-30");
    await expect(chart).toContainText("0 TAO · Free plus reserved at 2026-11-30");
    await expect(chart.locator(".mg-line-active")).toHaveCount(0);
  });

  for (const invalid of [true, false]) {
    test(`distinguishes an empty observation from missing evidence (${invalid})`, async ({
      page,
    }) => {
      const data = {
        ...pageData,
        account_first_day: null,
        account_last_day: null,
        next_before: null,
        points: [],
        point_count: invalid ? 1 : 0,
        genesis: { ...genesis, balance: null },
      };
      await page.route(history, (request) => request.fulfill({ json: { ok: true, data } }));
      await gotoThroughRestart(page, route);
      const chart = page.getByRole("region", { name: "Balance by day", exact: true });
      const notice = invalid ? "Balance history unavailable" : "no balance recorded";
      await expect(chart).toContainText(notice);
      await expect(chart).not.toContainText("0 TAO");
      if (invalid) {
        await expect(chart.getByText("Balance at genesis")).toHaveCount(0);
      } else {
        await chart.getByText("Balance at genesis").tap();
        await expect(chart.getByText("This account had no entry at genesis.")).toBeVisible();
      }
    });
  }
});
