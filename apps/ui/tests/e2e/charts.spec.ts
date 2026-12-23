import { test, expect, type Locator, type Page } from "@playwright/test";
import { gotoThroughRestart } from "./server-restart.ts";

// The two temporal charts (#11608) on their /design/primitives specimens:
// a 56-column StackedColumns with 8 series + Other, and a LineWithWindow.
// No API data is involved.

const ROUTE = "/design/primitives";

async function open(page: Page) {
  await gotoThroughRestart(page, ROUTE);
  await page.locator("#charts").waitFor();
  await page.locator("#charts").scrollIntoViewIfNeeded();
}

test.describe("StackedColumns", () => {
  test("hovering a segment makes its series the active entity and recolours the rest", async ({
    page,
  }) => {
    await open(page);
    const chart = page.locator("[data-mg-stack]").first();
    const segment = chart.locator('.mg-stack-stack i[data-entity="Targon"]').nth(10);
    await segment.hover();
    await expect(chart).toHaveAttribute("data-series-active", "true");
    // Every Targon segment keeps its colour; every other segment is idle.
    // Scoped to the stacks: the tooltip lives in the same root and its swatches
    // are <i> too.
    const counts = await chart.evaluate((el) => {
      const seg = (s: string) => el.querySelectorAll(`.mg-stack-stack ${s}`).length;
      return {
        targonDim: seg('i[data-entity="Targon"][data-dim="true"]'),
        targonActive: seg('i[data-entity="Targon"][data-active="true"]'),
        otherDim: seg('i:not([data-entity="Targon"])[data-dim="true"]'),
        otherLit: seg('i:not([data-entity="Targon"]):not([data-dim="true"])'),
      };
    });
    expect(counts.targonDim).toBe(0);
    expect(counts.targonActive).toBe(56);
    expect(counts.otherLit).toBe(0);
    expect(counts.otherDim).toBeGreaterThan(0);
    const idle = await segment.evaluate(
      (el) =>
        getComputedStyle(el.parentElement!.querySelector('i[data-entity="Apex"]')!).backgroundColor,
    );
    const lit = await segment.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(idle).not.toBe(lit);
    // The tooltip names the column and marks the hovered series' row.
    const tip = chart.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip.locator('.mg-chart-tooltip-row[data-current="true"]')).toHaveText(/Targon/);
    await expect(tip.locator('.mg-chart-tooltip-row[data-muted="true"]')).toHaveCount(8);
    await page.mouse.move(0, 0);
    await expect(chart).not.toHaveAttribute("data-series-active", "true");
  });

  test("Tab reaches the columns once; ArrowUp walks the focused column's segments", async ({
    page,
  }) => {
    await open(page);
    const chart = page.locator("[data-mg-stack]").first();
    await chart.locator(".mg-stack-col").first().focus();
    const focused = () =>
      page.evaluate(() => document.activeElement?.getAttribute("data-entity") ?? null);
    await expect.poll(focused).toBe("d0");
    await page.keyboard.press("ArrowRight");
    await expect.poll(focused).toBe("d1");
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => chart.getAttribute("data-series-active")).toBe("true");
    await page.keyboard.press("Escape");
    await expect.poll(() => chart.getAttribute("data-series-active")).toBeNull();
  });
});

test.describe("StackedColumns at 375", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

  test("at 375 the plot scrolls and no bar is thinner than 15px", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const chart = page.locator("[data-mg-stack]").first();
    const scroll = chart.locator(".mg-stack-scroll");
    const geometry = await scroll.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
      stacks: Array.from(el.querySelectorAll(".mg-stack-stack")).map(
        (s) => s.getBoundingClientRect().width,
      ),
    }));
    expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth);
    // Scrolled to the latest column on mount.
    expect(geometry.scrollLeft).toBeGreaterThan(0);
    await expect(chart).toHaveAttribute("data-overflow", "true");
    await expect(chart).toHaveAttribute("data-scroll-end", "true");
    await expect(chart).not.toHaveAttribute("data-scroll-start", "true");
    await expect(scroll).toHaveAttribute(
      "aria-label",
      /Scroll horizontally to inspect more periods/,
    );
    expect(await scroll.evaluate((el) => getComputedStyle(el).maskImage)).toBe("none");
    await scroll.evaluate((el) => {
      el.scrollLeft = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(chart).toHaveAttribute("data-scroll-start", "true");
    await expect(chart).not.toHaveAttribute("data-scroll-end", "true");
    expect(geometry.stacks.length).toBe(56);
    for (const w of geometry.stacks) expect(w).toBeGreaterThanOrEqual(15);
    // The page itself never scrolls sideways.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBe(0);
    const plotTop = () => scroll.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    const topBeforePin = await plotTop();
    // The pinned panel stays below the plot so the marks do not jump on tap.
    await chart.locator(".mg-stack-col").last().tap();
    const tip = chart.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip).toHaveAttribute("data-placement", "static");
    expect(Math.abs((await plotTop()) - topBeforePin)).toBeLessThanOrEqual(1);
    await expect(chart.locator(".mg-stack-stack i").first()).toHaveCSS("transition-duration", "0s");
  });
});

/** How far each column's label stands from the middle of its own bar, in px. */
const labelOffsets = (chart: Locator) =>
  chart.evaluate((el) => {
    const middle = (node: Element) => {
      const { left, width } = node.getBoundingClientRect();
      return left + width / 2;
    };
    const bars = [...el.querySelectorAll(".mg-stack-col")];
    const labels = [...el.querySelectorAll(".mg-stack-axis > div")];
    if (!bars.length || labels.length !== bars.length) throw new Error("labels and bars differ");
    return bars.map((bar, i) => {
      const label = labels[i]!;
      if (label.getAttribute("data-entity") !== bar.getAttribute("data-entity"))
        throw new Error(`label ${i} names another column`);
      return Math.abs(
        middle(label.querySelector(".mg-stack-axis-label")!) -
          middle(bar.querySelector(".mg-stack-stack")!),
      );
    });
  });

for (const width of [375, 1280]) {
  test(`every date stands over its own bar at ${width}px`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    // One registration a day for 90 days: long enough to scroll at any width.
    await page.route("**/api/v1/chain/subnet-lifecycle*", (route) =>
      route.fulfill({
        json: {
          ok: true,
          data: {
            entry_count: 90,
            entries: Array.from({ length: 90 }, (_, i) => ({
              netuid: 1 + i,
              event: "registered",
              block_number: 9_785_000 - i * 7_200,
              observed_at: new Date(Date.UTC(2026, 11, 23, 12) - i * 86_400_000).toISOString(),
              predates_capture: false,
            })),
          },
        },
      }),
    );
    await gotoThroughRestart(page, "/subnets#churn");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.locator("#churn").scrollIntoViewIfNeeded();
    const chart = page.locator("#churn [data-mg-stack]");
    await expect(chart.locator(".mg-stack-col")).toHaveCount(90);
    await expect(chart).toHaveAttribute("data-overflow", "true");
    const offsets = await labelOffsets(chart);
    for (const [name, i] of [
      ["first", 0],
      ["middle", 45],
      ["last", 89],
    ] as const)
      expect(offsets[i], `the ${name} column's label`).toBeLessThanOrEqual(1);
    expect(Math.max(...offsets)).toBeLessThanOrEqual(1);
    // The newest day ends the chart: nothing is scrolled to after it.
    const after = await chart.locator(".mg-stack-scroll").evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      const bars = el.querySelectorAll(".mg-stack-stack");
      return (
        el.getBoundingClientRect().right - bars[bars.length - 1]!.getBoundingClientRect().right
      );
    });
    expect(after).toBeLessThanOrEqual(12);
    await chart.screenshot({ path: info.outputPath(`dates-90-${width}.png`) });
  });

  test(`a short chart's labels stand over their bars at ${width}px`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await gotoThroughRestart(page, "/subnets/1/distribution");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const chart = page.locator("#spread [data-mg-stack]");
    await expect(chart.locator(".mg-stack-stack").first()).toBeVisible();
    expect(Math.max(...(await labelOffsets(chart)))).toBeLessThanOrEqual(1);
    await chart.screenshot({ path: info.outputPath(`labels-short-${width}.png`) });
  });

  test(`a long stacked chart shows its first and last column whole at ${width}px`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    const chart = page.locator("[data-mg-stack]").first();
    for (const [end, side] of [
      ["last", "right"],
      ["first", "left"],
    ] as const) {
      const cut = await chart.locator(".mg-stack-scroll").evaluate((el, first) => {
        el.scrollLeft = first ? 0 : el.scrollWidth;
        el.dispatchEvent(new Event("scroll"));
        const stacks = [...el.querySelectorAll(".mg-stack-stack")];
        const bar = stacks.at(first ? 0 : -1)!.getBoundingClientRect();
        const view = el.getBoundingClientRect();
        return first ? view.left - bar.left : bar.right - view.right;
      }, end === "first");
      expect(cut, `the ${end} column passes the ${side} edge`).toBeLessThanOrEqual(0.5);
      await chart.screenshot({ path: info.outputPath(`stack-${width}-${end}.png`) });
    }
    // Arrows only where there is something to scroll to.
    const scrolls = await chart
      .locator(".mg-stack-scroll")
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(await chart.getAttribute("data-overflow")).toBe(scrolls ? "true" : null);
  });
}

test.describe("LineWithWindow", () => {
  test("hovering a point draws the cursor and names the date; arrows step points", async ({
    page,
  }) => {
    await open(page);
    const line = page.locator("[data-mg-line]").first();
    await expect(line.locator(".mg-line-muted")).toHaveCount(1);
    await expect(line.locator(".mg-line-active")).toHaveCount(1);
    await expect(line.locator(".mg-line-marker")).toHaveCount(3);
    await expect(line.locator(".mg-line-end")).toHaveText(/^[+−]\d+%$|^0%$/);
    const hits = line.locator(".mg-line-hit");
    await hits.nth(40).hover();
    await expect(line.locator(".mg-line-cursor")).toHaveCount(1);
    const tip = line.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip.locator("strong")).toHaveText(/^[A-Z]{3} \d{1,2}$/);
    await hits.nth(40).focus();
    const focused = () =>
      page.evaluate(() => document.activeElement?.getAttribute("data-entity") ?? null);
    const before = await focused();
    await page.keyboard.press("ArrowRight");
    await expect.poll(focused).not.toBe(before);
    await page.keyboard.press("Escape");
    await expect(line.locator(".mg-line-cursor")).toHaveCount(0);
  });
});

test.describe("LineWithWindow at 375", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

  test("pins the detail panel below the plot while leaving the line in place", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    const line = page.locator("[data-mg-line]").first();
    const plot = line.locator(".mg-line-plot > svg");
    const plotTop = () => plot.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    const topBeforePin = await plotTop();
    await line.locator(".mg-line-hit").nth(40).tap();
    const tip = line.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip).toHaveAttribute("data-placement", "static");
    await expect(line.locator(".mg-line-cursor")).toHaveCount(1);
    expect(Math.abs((await plotTop()) - topBeforePin)).toBeLessThanOrEqual(1);
    const plotBottom = await plot.evaluate((el) => el.getBoundingClientRect().bottom);
    const tipTop = await tip.evaluate((el) => el.getBoundingClientRect().top);
    expect(tipTop).toBeGreaterThanOrEqual(plotBottom);
  });
});

test.describe("Chart menu", () => {
  test("downloads the plotted numbers as CSV and the chart as an image", async ({ page }) => {
    await open(page);
    const line = page.locator("[data-mg-line]").first();
    const name = (await line.locator(".mg-line-plot").getAttribute("aria-label")) ?? "";
    const trigger = line.locator(".mg-chart-menu .mg-dt-menu-trigger");
    await expect(trigger).toHaveCount(1);
    const label = (await trigger.getAttribute("aria-label")) ?? "";
    expect(label).toMatch(/ options$/);
    expect(name.length).toBeGreaterThan(0);

    await trigger.click();
    const [csv] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download CSV" }).click(),
    ]);
    expect(csv.suggestedFilename()).toMatch(/^[a-z0-9-]+\.csv$/);
    const body = await (await csv.createReadStream())!.toArray();
    const text = Buffer.concat(body).toString("utf8");
    const rows = text.split("\n");
    expect(rows[0]).toMatch(/^time,/);
    expect(rows.length).toBeGreaterThan(30);
    expect(rows[1]).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z,-?\d/);

    await trigger.click();
    const [image] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download image" }).click(),
    ]);
    expect(image.suggestedFilename()).toMatch(/^[a-z0-9-]+\.(png|svg)$/);
  });

  test("the stacked chart's CSV keeps every series, Other unrolled", async ({ page }) => {
    await open(page);
    const chart = page.locator("[data-mg-stack]").first();
    await chart.locator(".mg-chart-menu .mg-dt-menu-trigger").click();
    const [csv] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download CSV" }).click(),
    ]);
    const body = await (await csv.createReadStream())!.toArray();
    const header = Buffer.concat(body).toString("utf8").split("\n")[0]!;
    expect(header.startsWith("period,total,")).toBe(true);
    expect(header.split(",")).toHaveLength(2 + 12);
    expect(header).toContain("Dippy");
  });
});

test.describe("Treemap", () => {
  test("one tile per item, area by value, colour by change, and a tooltip on hover", async ({
    page,
  }) => {
    await open(page);
    const map = page.locator("[data-mg-tree]").first();
    const tiles = map.locator(".mg-tree-tile");
    await expect(tiles).toHaveCount(16);
    // The specimen's eighth item has no change: neutral, never "unchanged".
    await expect(map.locator('.mg-tree-tile[data-tone="unknown"]')).toHaveCount(1);
    const box = await map.locator(".mg-tree-plot").boundingBox();
    const first = await tiles.first().boundingBox();
    const last = await tiles.last().boundingBox();
    expect(box && first && last).toBeTruthy();
    // Largest first: the leading tile outweighs the last by a wide margin.
    expect(first!.width * first!.height).toBeGreaterThan(5 * last!.width * last!.height);
    await tiles.first().hover();
    const tip = map.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip.locator("strong")).toHaveText("Apex");
  });
});

test.describe("Heatmap", () => {
  test("a cell per subnet and window, and the tooltip names both", async ({ page }) => {
    await open(page);
    const heat = page.locator("[data-mg-heat]").first();
    await expect(heat.locator(".mg-heat-cell")).toHaveCount(8 * 4);
    await expect(heat.locator('.mg-heat-cell[data-tone="unknown"]')).toHaveCount(1);
    await heat.locator(".mg-heat-cell").nth(1).hover();
    const tip = heat.locator(".mg-chart-tooltip");
    await expect(tip).toBeVisible();
    await expect(tip.locator("strong")).toHaveText("Apex");
    await expect(tip).toContainText("1d");
  });
});
