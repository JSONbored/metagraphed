import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { harPathForRoute } from "./har-path.ts";
import { gotoThroughRestart } from "./server-restart.ts";

type Row = { netuid: number; [metric: string]: unknown };

const recorded = JSON.parse(readFileSync(harPathForRoute("/subnets/screener"), "utf8"));
const network = JSON.parse(recorded.log.entries[0].response.content.text).data as {
  subnets: Row[];
  [key: string]: unknown;
};

/** The API's own rules over the recorded network, so a filter really filters. */
function answer(params: URLSearchParams) {
  const conditions = (params.get("filter") ?? "").split(",").filter(Boolean);
  const passes = (condition: string, row: Row) => {
    const [metric, op, value] = condition.split(":") as [string, string, string];
    const read = row[metric] as number | null;
    return read !== null && (op === "gte" ? read >= Number(value) : read <= Number(value));
  };
  const only = params.get("netuids")?.split(",").map(Number);
  const listed = network.subnets.filter((row) => !only || only.includes(row.netuid));
  const sort = params.get("sort") ?? "tao_emission_share";
  const sign = params.get("order") === "asc" ? 1 : -1;
  const subnets = listed
    .filter((row) => conditions.every((condition) => passes(condition, row)))
    .sort((a, b) => {
      const [x, y] = [a[sort] as number | null, b[sort] as number | null];
      if (x === y) return a.netuid - b.netuid;
      return x === null ? 1 : y === null ? -1 : sign * (x - y);
    });
  return {
    ...network,
    window: params.get("window"),
    total: subnets.length,
    count: subnets.length,
    filters: conditions.map((condition) => {
      const [metric, op, value] = condition.split(":") as [string, string, string];
      return {
        metric,
        op,
        value: Number(value),
        matched: listed.filter((row) => passes(condition, row)).length,
        unmeasured: listed.filter((row) => row[metric] === null).length,
      };
    }),
    subnets,
  };
}

test.describe("subnet screener", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    test(`filter, sort, save and share a screen in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      const asked: URLSearchParams[] = [];
      let down = false;
      await page.route("**/api/v1/chain/subnet-screener?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        asked.push(params);
        const data = answer(params);
        return route.fulfill({
          json: { ok: true, data: down ? { ...data, total: null, subnets: [] } : data },
        });
      });
      await gotoThroughRestart(page, "/subnets/screener");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#screen");
      const rows = section.locator("tbody tr");
      const status = section.getByRole("status");
      const total = network.subnets.length;
      await expect(status).toContainText(`${total} of ${total} active subnets`);
      await expect(status).toContainText("UTC");

      // A percentage is typed as one and sent as a fraction.
      const add = section.getByRole("form", { name: "Add a filter" });
      await add.getByLabel("Metric").selectOption("delegation_tao_return");
      const value = add.getByLabel("Value, %");
      await value.fill("ten");
      await value.press("Enter");
      await expect(add.getByRole("alert")).toContainText("Enter a number");
      await value.fill("5");
      await value.press("Enter");
      const active = section.getByRole("list", { name: "Active filters" });
      await expect(active).toContainText("Delegation ≥ 5.00%");
      await expect(active).toContainText("without a reading");
      expect(asked.at(-1)!.get("filter")).toBe("delegation_tao_return:gte:0.05");
      const matches = answer(asked.at(-1)!).subnets;
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.length).toBeLessThan(total);
      await expect(status).toContainText(`${matches.length} of ${total} active subnets`);
      await expect(rows).toHaveCount(matches.length);

      // The API orders the rows, so ties and gaps follow its rules.
      await section.getByRole("button", { name: "Pool", exact: true }).press("Enter");
      await expect.poll(() => asked.at(-1)!.get("sort")).toBe("pool_tao");
      expect(asked.at(-1)!.get("order")).toBe("asc");
      await expect(rows.first()).toContainText(`SN${answer(asked.at(-1)!).subnets[0]!.netuid}`);

      await section.getByLabel("Save these filters as").fill("Rising");
      await section.getByRole("button", { name: "Save", exact: true }).tap();
      const link = page.url();

      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: info.outputPath(`screener-${theme}-${width}.png`),
          animations: "disabled",
        });
      }

      // The link alone is the screen.
      await page.goto("about:blank");
      await gotoThroughRestart(page, link.slice(new URL(link).origin.length));
      await expect(active).toContainText("Delegation ≥ 5.00%");
      await expect(rows).toHaveCount(matches.length);

      // So is the saved name, from a cleared page.
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      await active.getByRole("button", { name: /Remove filter Delegation/ }).tap();
      await expect(status).toContainText(`${total} of ${total} active subnets`);
      await section.getByRole("button", { name: "Rising", exact: true }).tap();
      await expect(rows).toHaveCount(matches.length);

      // A netuid nobody runs is an empty answer, and an unavailable read is not.
      const scope = section.getByRole("form", { name: "Exit size and subnets" });
      await scope.getByLabel("Only these netuids").fill("4096");
      await scope.getByRole("button", { name: "Apply" }).press("Enter");
      await expect(section).toContainText("No active subnet has a reading");
      down = true;
      await scope.getByLabel("Only these netuids").fill("1, 7");
      await scope.getByRole("button", { name: "Apply" }).press("Enter");
      await expect(section.getByRole("button", { name: /retry/i })).toBeVisible();
      down = false;
      await section.getByRole("button", { name: /retry/i }).click();
      await expect(status).toBeVisible();
      expect(asked.at(-1)!.get("netuids")).toBe("1,7");
    });
  }

  test("a row opens every period and the reasons for its gaps", async ({ page }) => {
    await page.route("**/api/v1/chain/subnet-screener?*", (route) =>
      route.fulfill({
        json: { ok: true, data: answer(new URL(route.request().url()).searchParams) },
      }),
    );
    const young = network.subnets.find((row) =>
      (row.missing as { reason: string }[]).some(
        ({ reason }) => reason === "registered_after_window_start",
      ),
    );
    const subject = young ?? network.subnets[0]!;
    await gotoThroughRestart(page, `/subnets/screener?subnets=${subject.netuid}`);
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const section = page.locator("#screen");
    await section
      .locator("tbody tr")
      .first()
      .getByRole("button", { expanded: false })
      .first()
      .press("Enter");
    await expect(section).toContainText("Registered at block");
    await expect(section).toContainText("90d");
    await expect(section).toContainText(young ? "Registered during the period." : "pruning order");
  });
});
