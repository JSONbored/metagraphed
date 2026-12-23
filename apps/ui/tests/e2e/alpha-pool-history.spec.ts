import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const amount = "9007199254740993";
const shares = "1234567890123456.00000000000000001";

const performance = {
  registered_at_block: 4,
  samples: [0, 7].map((days_ago) => ({
    days_ago,
    block_number: days_ago ? 100 : 1000,
    epoch_block: days_ago ? 92 : 992,
    captured_at: days_ago ? "2026-12-06T10:17:00.000Z" : "2026-12-13T10:17:00.000Z",
    alpha: days_ago ? "1000" : "1100",
    shares: "100",
    generation: "0",
    spot_block: days_ago ? 99 : 999,
    spot_at: days_ago ? "2026-12-06T10:16:00.000Z" : "2026-12-13T10:16:00.000Z",
    rao_per_alpha: days_ago ? "10000000" : "5000000",
    eth_block: null,
    usd_at: null,
    usd_per_tao: null,
  })),
  windows: [1, 7, 30, 90].map((days) => ({
    days,
    samples_observed: days < 7 ? 1 : 2,
    start_block: days === 7 ? 100 : null,
    end_block: 1000,
    alpha_return: days === 7 ? 0.1 : null,
    alpha_price_return: days === 7 ? -0.5 : null,
    tao_return: days === 7 ? -0.45 : null,
    tao_usd_return: null,
    usd_return: null,
    excess_usd_return: null,
    daily_tao_risk: null,
    reasons: days === 7 ? ["usd_unavailable", "insufficient_daily_marks"] : ["missing_start"],
  })),
};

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
      const quotes: string[] = [];
      await page.route("**/api/v1/subnets/19/swap-quote?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const amount = params.get("amount");
        if (amount !== "1000000001" || params.get("direction") !== "alpha_for_tao")
          return route.fallback();
        quotes.push(amount);
        return route.fulfill({
          json: {
            ok: true,
            data: {
              netuid: 19,
              amount,
              direction: "alpha_for_tao",
              block_number: 1250,
              block_hash: `0x${"a".repeat(64)}`,
              spot_price: "5000000",
              quote: {
                tao_amount: "4900000",
                alpha_amount: amount,
                tao_fee: "0",
                alpha_fee: "20",
                tao_slippage: "100000",
                alpha_slippage: "0",
              },
            },
          },
        });
      });
      await page.route(`${base}/${hotkey}/history*`, async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const before = params.get("before");
        if (params.get("include_performance") === "true") {
          expect(before).toBe("1001");
          expect(params.get("limit")).toBe("1");
          await route.fulfill({
            json: {
              ok: true,
              data: { netuid: 19, hotkey, history: [{ block_number: 1000 }], performance },
            },
          });
          return;
        }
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
      await gotoThroughRestart(page, "/subnets/19/holders#alpha-pools");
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
      await history.getByRole("button", { name: "Compare delegation returns" }).press("Enter");
      const returns = history.getByRole("region", { name: "SN19 delegation returns" });
      await expect(returns).toContainText("+10.000%");
      await expect(returns).toContainText("-45.000%");
      await expect(returns).toContainText("A recent TAO/USD reading");
      await returns.getByRole("button", { name: "90d" }).tap();
      await expect(returns).toContainText("No observation near the start");
      await expect(returns).not.toContainText("-45.000%");
      await returns.getByRole("button", { name: "7d" }).press("Enter");
      const exit = returns.getByLabel("Exit amount in alpha");
      await exit.fill("0.0000000001");
      await exit.press("Enter");
      await expect(returns).toContainText("up to nine decimal places");
      expect(quotes).toEqual([]);
      await exit.fill("1.000000001");
      await exit.press("Enter");
      await expect(returns).toContainText("0.0049 TAO");
      await expect(returns).toContainText("Swap fee 0 rao and 20 atomic α");
      await expect(returns).toContainText("Slippage 100000 rao");
      expect(quotes).toEqual(["1000000001"]);
      await capture("performance");
      await returns.getByText("Observations and method").press("Enter");
      await expect(returns).toContainText("5000000 rao per α at block 999");
      await history.getByRole("button", { name: "Hide returns" }).tap();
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
