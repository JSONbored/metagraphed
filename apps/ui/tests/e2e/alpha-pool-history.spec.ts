import { readFileSync } from "node:fs";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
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
      await expect(history).toContainText("Start of what is recorded: the first recorded epoch");
      await expect(history).toContainText("Epoch 92");
      await history.getByRole("button", { name: "Newer epochs" }).tap();
      await expect(history).toContainText("Epoch 592");
      await history.getByRole("button", { name: "Latest" }).tap();
      await expect(history).toContainText("Epoch 992");
      expect(requested).toEqual([null, null, "1000", "101"]);
    });
  }
});

type Epoch = {
  block_number: number;
  epoch_block: number;
  captured_at: string;
  alpha: string | null;
  shares: string | null;
  alpha_per_share: number | null;
};
type Registration = { registered_at_block: number; ended_at_block: number | null };
type Recorded = {
  hotkey: string;
  oldest_block: number;
  newest_block: number;
  registrations: Registration[];
  latest: Epoch[];
  first: Epoch[];
};
/** Readings of 2026-12-23. SN7 has been three subnets, SN141 only one. */
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/pool-history.json", import.meta.url), "utf8"),
) as Record<"7" | "141", Recorded>;

/** SN7's second subnet. Its blocks are the chain's. Its amounts are made up,
 * because none of its epochs were recorded when this was written. */
const EARLIER = 2_627_691;
const earlierEpoch = (block: number, index: number): Epoch => ({
  block_number: block,
  epoch_block: block - 60,
  captured_at: new Date(Date.UTC(2026, 10, 23, 8) - index * 4_320_000).toISOString(),
  alpha: String(3_200_000_000_000 - index * 9_000_000_000),
  shares: "3000000000000.5",
  alpha_per_share: 1.0666 - index * 0.003,
});
const earlier = {
  oldest_block: 4_920_351,
  newest_block: 9_568_020,
  latest: Array.from({ length: 8 }, (_, i) => earlierEpoch(9_568_020 - i * 360, i)),
  first: [
    {
      ...earlierEpoch(4_920_351, 0),
      captured_at: "2025-02-13T18:00:00.000Z",
      alpha: "1000000000",
      shares: "1000000000",
      alpha_per_share: 1,
    },
  ],
};

/** The history route as the API answers it, for one subnet. */
async function serve(page: Page, netuid: "7" | "141", gone = false) {
  const base = recorded[netuid];
  const registrations = gone ? base.registrations.slice(1) : base.registrations;
  const newest = registrations[0]!;
  const asked: URLSearchParams[] = [];
  const pools = `**/api/v1/subnets/${netuid}/alpha-pools`;
  await page.route(pools, (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          netuid: Number(netuid),
          pool_count: 0,
          pools: [],
          registered_at_block: newest.registered_at_block,
          registration_ended_at_block: newest.ended_at_block,
        },
      },
    }),
  );
  await page.route(`${pools}/${base.hotkey}/history*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    asked.push(params);
    const registered = Number(params.get("registration") ?? newest.registered_at_block);
    const read =
      registered === EARLIER
        ? earlier
        : registered === base.registrations[0]!.registered_at_block
          ? base
          : null;
    const before = params.get("before");
    const first = before === String((read?.oldest_block ?? 0) + 1);
    const history = first ? read!.first : (read?.latest ?? []);
    const end = history[0];
    return route.fulfill({
      json: {
        ok: true,
        data: {
          netuid: Number(netuid),
          hotkey: base.hotkey,
          registered_at_block: registered,
          registration_ended_at_block:
            registrations.find((row) => row.registered_at_block === registered)?.ended_at_block ??
            null,
          registrations,
          oldest_block: read?.oldest_block ?? null,
          newest_block: read?.newest_block ?? null,
          epoch_count: history.length,
          next_before: first || !read ? null : history.at(-1)!.block_number,
          history,
          performance:
            params.get("include_performance") === "true" && end
              ? {
                  registered_at_block: registered,
                  samples: [{ ...performance.samples[0], block_number: end.block_number }],
                  windows: performance.windows.map((row) => ({
                    ...row,
                    start_block: null,
                    end_block: end.block_number,
                  })),
                }
              : null,
        },
      },
    });
  });
  return { hotkey: base.hotkey, asked };
}

test.describe("pool history of a reused netuid", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    const open = async (page: Page, netuid: "7" | "141", gone = false) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      const { hotkey, asked } = await serve(page, netuid, gone);
      await gotoThroughRestart(page, `/subnets/${netuid}/holders#alpha-pools`);
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#alpha-pools");
      await section.scrollIntoViewIfNeeded();
      await section.getByText("Look up history by hotkey").press("Enter");
      const field = section.getByLabel("Pool hotkey");
      await field.fill(hotkey);
      await field.press("Enter");
      const history = section.getByRole("region", { name: "Pool epoch history" });
      await expect(history.getByRole("list", { name: "Recorded epochs" })).toBeVisible();
      return { section, history, asked };
    };
    const capture = async (page: Page, info: TestInfo, name: string, anchor = "history") => {
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
        const target = page.locator(
          anchor === "history" ? 'section[aria-label="Pool epoch history"]' : "#alpha-pools",
        );
        await target.evaluate((node) => {
          node.scrollIntoView({ block: "start" });
          window.scrollBy(0, -140);
        });
        await page.screenshot({
          path: info.outputPath(`pool-${name}-${theme}-${width}.png`),
          animations: "disabled",
        });
        // A chart's last marker may pass the section's edge, not the screen's.
        const outside = await target.evaluate((node) =>
          [...node.querySelectorAll("*")]
            .filter((el) => {
              const { left, right, width } = el.getBoundingClientRect();
              return width > 0 && (left < -1 || right > innerWidth + 1);
            })
            .map((el) => el.outerHTML.slice(0, 120)),
        );
        expect(outside).toEqual([]);
      }
    };

    test(`each subnet that used the netuid reads on its own in ${theme}`, async ({
      page,
    }, info) => {
      const { history, asked } = await open(page, "7");
      const choice = history.getByLabel("Subnets that have used netuid 7");
      await expect(choice).toHaveValue("9568319");
      await expect(choice.locator("option")).toHaveText([
        "From block 9,568,319 · current",
        "Blocks 2,627,691 to 9,568,298 · gone",
        "Blocks 1,470,064 to 2,627,691 · gone",
      ]);
      await expect(history).not.toContainText("earlier subnet");
      expect(asked[0]!.has("registration")).toBe(false);
      await capture(page, info, "reused-current");

      // The current subnet's record begins long after its registration.
      await history.getByRole("button", { name: "First record" }).tap();
      await expect(history).toContainText(
        "Start of what is recorded, not of this registration: the first recorded epoch, at block 9,620,100, is 51,781 blocks after it was registered at block 9,568,319.",
      );
      await expect(choice).toHaveValue("9568319");
      await capture(page, info, "reused-current-start");

      // Another subnet starts at its own newest epoch, never the old page.
      await choice.selectOption("2627691");
      await expect(history).toContainText("This is an earlier subnet that used netuid 7.");
      await expect(history).toContainText("Epoch 9,567,960");
      await expect(history).not.toContainText("Epoch 9,619,792");
      expect(asked.at(-1)!.get("registration")).toBe("2627691");
      expect(asked.at(-1)!.has("before")).toBe(false);
      await capture(page, info, "reused-earlier");

      // Its returns are its own, and nothing can be sold on it.
      await history.getByRole("button", { name: "Compare delegation returns" }).press("Enter");
      const returns = history.getByRole("region", { name: "SN7 delegation returns" });
      await expect(returns.getByRole("button", { name: "7d" })).toBeVisible();
      expect(asked.at(-1)!.get("include_performance")).toBe("true");
      expect(asked.at(-1)!.get("registration")).toBe("2627691");
      await expect(returns).not.toContainText("Current exit estimate");

      await history.getByRole("button", { name: "First record" }).tap();
      await expect(history).toContainText("at block 4,920,351, is 2,292,660 blocks after");
      await choice.selectOption("1470064");
      await expect(history).toContainText("No epochs are recorded for this registration.");
      await choice.selectOption("9568319");
      await expect(history).toContainText("Epoch 9,785,032");
      await expect(history).not.toContainText("earlier subnet");
      await history.getByRole("button", { name: "Compare delegation returns" }).press("Enter");
      await expect(returns).toContainText("Current exit estimate");
    });

    test(`a netuid used once has nothing to choose in ${theme}`, async ({ page }, info) => {
      const { history } = await open(page, "141");
      await expect(history).toContainText("Epoch 9,785,");
      await expect(history.getByRole("combobox")).toHaveCount(0);
      await capture(page, info, "normal-current");
      await history.getByRole("button", { name: "First record" }).tap();
      await expect(history).toContainText(
        "Start of this registration: its first recorded epoch, at block 9,758,857, is 353 blocks after it was registered at block 9,758,504.",
      );
      await capture(page, info, "normal-start");
    });

    test(`a subnet that is gone is said to be gone in ${theme}`, async ({ page }, info) => {
      const { section, history } = await open(page, "7", true);
      await expect(section).toContainText(
        "SN7 no longer exists. It was gone by block 9,568,298. These are the last pools recorded for it.",
      );
      await expect(history).toContainText("This is what was recorded of it.");
      await expect(history).toContainText("Epoch 9,567,960");
      await capture(page, info, "gone", "section");
    });
  }
});
