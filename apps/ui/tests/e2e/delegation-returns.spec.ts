import { expect, test } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

const best = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
const unmeasured = "5D9jTyxtJNjKyNFfgaS5BRqQ4medQHA2F77merBjq82xX3Az";

const mark = (days_ago: number) => ({
  days_ago,
  block_number: days_ago ? 9000100 : 9050500,
  epoch_block: days_ago ? 9000090 : 9050490,
  captured_at: days_ago ? "2026-12-06T10:17:00.000Z" : "2026-12-13T10:17:00.000Z",
  spot_block: 9000099,
  spot_at: "2026-12-06T10:16:00.000Z",
  rao_per_alpha: "10000000",
  eth_block: null,
  usd_at: null,
  usd_per_tao: null,
});

function answer(window: string) {
  const measured = window === "7d";
  const row = (hotkey: string, alpha: number | null) => ({
    netuid: 19,
    hotkey,
    validator_permit: true,
    start_alpha: alpha === null ? null : "1000000000000",
    start_shares: alpha === null ? null : "999999999999.00000000000000001",
    end_alpha: "1100000000000",
    end_shares: "999999999999.00000000000000001",
    alpha_return: alpha,
    tao_return: alpha === null ? null : -0.45,
    usd_return: null,
    excess_usd_return: null,
    daily_tao_risk: null,
    samples_observed: 8,
    reasons: alpha === null ? ["missing_start"] : ["usd_unavailable"],
  });
  return {
    schema_version: 1,
    window,
    window_days: measured ? 7 : 90,
    netuid: 19,
    hotkey: null,
    observed_block: 9050500,
    captured_at: "2026-12-13T10:17:00.000Z",
    sampling: "daily",
    count: 2,
    subnets: [
      {
        netuid: 19,
        registered_at_block: 4,
        start: measured ? mark(7) : null,
        end: mark(0),
        samples_observed: 8,
        alpha_price_return: measured ? -0.5 : null,
        tao_usd_return: null,
        validators: {
          validators: 2,
          validators_measured: measured ? 1 : 0,
          alpha_coverage: measured ? 0.5 : 0,
          alpha_return: measured ? 0.1 : null,
          median_alpha_return: measured ? 0.1 : null,
          tao_return: measured ? -0.45 : null,
          usd_return: null,
        },
      },
    ],
    returns: [row(best, measured ? 0.1 : null), row(unmeasured, null)],
  };
}

test.describe("delegation returns", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    test(`compare one subnet's validators in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      const asked: (string | null)[] = [];
      let unavailable = true;
      await page.route("**/api/v1/chain/delegation-returns*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get("netuid")).toBe("19");
        const window = params.get("window")!;
        asked.push(window);
        const data = answer(window);
        if (unavailable) {
          unavailable = false;
          return route.fulfill({ json: { ok: true, data: { ...data, count: null, returns: [] } } });
        }
        return route.fulfill({ json: { ok: true, data } });
      });
      await gotoThroughRestart(page, "/subnets/19/holders#alpha-pools");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#alpha-pools");
      await section.scrollIntoViewIfNeeded();
      const compare = section.getByRole("button", { name: "Compare validator returns" });
      await expect(compare).toBeVisible();
      expect(asked).toEqual([]);
      await compare.press("Enter");
      const returns = section.getByRole("region", { name: "SN19 validator returns" });
      // An unavailable read is an error with a retry, never an empty ranking.
      await returns.getByRole("button", { name: /retry/i }).click();
      await expect(returns).toContainText("-45.00%");
      await expect(returns).toContainText("1 of 2 validators");
      await expect(returns).toContainText("UTC");
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await returns.evaluate((node) => node.scrollIntoView({ block: "center" }));
        const overflow = await returns.evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: info.outputPath(`returns-${theme}-${width}.png`),
          animations: "disabled",
        });
      }
      await returns.getByRole("button", { name: "90d" }).tap();
      await expect(returns).toContainText("No usable observation at the start");
      await expect(returns).not.toContainText("-45.00%");
      expect(asked).toEqual(["7d", "7d", "90d"]);
    });
  }
});
