import { expect, test } from "@playwright/test";
import { truncateSs58 } from "../../src/lib/metagraphed/resolve-address";
import { gotoThroughRestart } from "./server-restart.ts";

const owner = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const leader = "5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp";
// Keep the site's two sticky bars in normal flow during a section capture.
// Otherwise the bars paint across the middle of a tall mobile screenshot.
const capture = { style: ".mg-header, .mg-section-nav { position: static !important; }" };
const ownership = {
  status: "below_threshold",
  block_hash: `0x${"ab".repeat(32)}`,
  spec_version: 502,
  owner_coldkey: owner,
  leader_coldkey: leader,
  registered_at: 100,
  eligible_at: 2629900,
  alpha_out_raw: "1100000000000",
  protocol_alpha_raw: "90000000000",
  burned_alpha_raw: "10000000000",
  eligible_alpha_raw: "1000000000000",
  threshold_percent: 18,
  leader_percent: 17.5,
  gap_alpha: 5,
};
const snapshot = {
  schema_version: 1,
  netuid: 19,
  queried_at_block: 9200000,
  king: leader,
  owner_hotkey: owner,
  count: 1,
  leaderboard: [{ hotkey: leader, locked_mass: 250000000000, conviction: 175000000000 }],
  ownership,
};

test.describe("subnet ownership", () => {
  test.use({ serviceWorkers: "block", hasTouch: true });

  for (const theme of ["light", "dark"]) {
    test(`challenge and evidence in ${theme}`, async ({ page }, info) => {
      await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route("**/api/v1/subnets/19/conviction*", (route) =>
        route.fulfill({ json: { ok: true, data: snapshot } }),
      );
      await gotoThroughRestart(page, "/subnets/19#ownership");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#ownership");
      await section.scrollIntoViewIfNeeded();
      await expect(section).toContainText("Challenger below the threshold");
      await expect(section).toContainText("17.5%");
      await expect(section).toContainText("5 α of conviction below");
      await expect(section.locator(`a[href="/accounts/${leader}"]`).first()).toBeVisible();
      await expect(section.locator('a[href="/blocks/9200000"]')).toBeVisible();
      const toggle = section.getByText("Keys, supply and lock evidence");
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const state of ["summary", "evidence"]) {
          if (state === "evidence") await toggle.press("Enter");
          await section.evaluate((node) => node.scrollIntoView({ block: "center" }));
          const overflow = await section.evaluate((node) => node.scrollWidth - node.clientWidth);
          expect(overflow).toBeLessThanOrEqual(1);
          await section.screenshot({
            ...capture,
            path: info.outputPath(`control-${state}-${theme}-${width}.png`),
            animations: "disabled",
          });
        }
        await expect(section.getByText("1000.000000000 α", { exact: true })).toBeVisible();
        await toggle.tap();
        await expect(section.locator("details").first()).not.toHaveAttribute("open");
      }
    });
  }

  test("opens only selected evidence and follows prior registrations", async ({ page }, info) => {
    const calls: string[] = [];
    const cursor = "1796223012000.200.5";
    await page.setViewportSize({ width: 375, height: 900 });
    await page.route("**/api/v1/subnets/19/conviction*", (route) =>
      route.fulfill({ json: { ok: true, data: snapshot } }),
    );
    await page.route("**/api/v1/subnets/19/events?*", (route) => {
      const search = new URL(route.request().url()).searchParams;
      const kind = search.get("kind");
      if (search.get("limit") !== "10") return route.fallback();
      const prior = search.get("cursor") === cursor;
      const terms = kind === "PerpetualLockUpdated";
      const block = prior ? 90 : terms ? 240 : kind === "StakeLocked" ? 220 : 200;
      const events =
        kind === "StakeUnlocked"
          ? []
          : [
              {
                block_number: block,
                event_index: 5,
                event_kind: kind,
                netuid: 19,
                coldkey: owner,
                hotkey: terms ? null : leader,
                alpha_amount: kind === "StakeLocked" ? " " : null,
                observed_at: "2026-12-02T15:00:12.000Z",
              },
            ];
      const next = kind === "LockMoved" && !prior ? cursor : null;
      const data = { netuid: 19, events, event_count: events.length, next_cursor: next };
      return route.fulfill({ json: { ok: true, data } });
    });
    await page.route("**/api/v1/blocks/*/chain-events*", (route) => {
      const block = Number(new URL(route.request().url()).pathname.split("/").at(-2));
      const method =
        block === 240 ? "PerpetualLockUpdated" : block === 220 ? "StakeLocked" : "LockMoved";
      calls.push(String(block));
      const event = {
        block_number: block,
        event_index: 5,
        extrinsic_index: 4,
        pallet: "SubtensorModule",
        method,
        args: {
          netuid: [block === 90 ? 20 : 19],
          coldkey: owner,
          origin_hotkey: owner,
          destination_hotkey: leader,
          hotkey: leader,
          enabled: false,
          amount: [90123456789],
        },
      };
      const data = { block_number: block, count: 1, events: [event] };
      return route.fulfill({ json: { ok: true, data } });
    });
    await gotoThroughRestart(page, "/subnets/19#ownership");
    const section = page.locator("#ownership");
    await section.scrollIntoViewIfNeeded();
    await expect(section).toContainText("Challenger below the threshold");
    await section.getByText("Lock activity across registrations").tap();
    const row = section.locator("li:has(summary)");
    await expect(row).toContainText("Support moved");
    expect(calls).toEqual([]);
    await row.locator("summary").press("Enter");
    await expect(row).toContainText(`From · ${truncateSs58(owner)}`);
    await expect(row).toContainText(`To · ${truncateSs58(leader)}`);
    await expect(row.locator('a[href="/events/200/5"]')).toBeVisible();
    await expect(row.locator('a[href="/extrinsics/200-4"]')).toBeVisible();
    await expect(row).toContainText("without specifying an amount");
    expect(calls).toEqual(["200"]);
    await section.screenshot({ ...capture, path: info.outputPath("control-action-375.png") });
    await section.getByRole("button", { name: "Older actions" }).tap();
    await expect(row).toContainText("Earlier registration");
    await row.locator("summary").tap();
    await expect(row).toContainText("Event details unavailable");
    await section.getByRole("button", { name: "Newer actions" }).tap();
    await expect(row.locator('a[href="/blocks/200"]')).toBeVisible();
    await section.getByRole("button", { name: "Older actions" }).tap();
    const filter = section.getByLabel("Lock action");
    await filter.selectOption("PerpetualLockUpdated");
    await expect(row).toContainText("Lock terms changed");
    await row.locator("summary").tap();
    await expect(row).toContainText("Lock switched to gradual release");
    await filter.selectOption("StakeLocked");
    await expect(row.locator("summary")).toHaveText("Alpha locked");
    await row.locator("summary").tap();
    await expect(row).toContainText("90.123456789 α");
    await filter.selectOption("StakeUnlocked");
    await expect(section).toContainText("No indexed records on this page");
  });

  for (const [status, message] of [
    ["threshold_exceeded", "transfer unconfirmed"],
    ["owner_leads", "The current owner leads"],
    ["unavailable", "Ownership evidence is incomplete"],
  ]) {
    test(`distinguishes ${status}`, async ({ page }) => {
      const current = status === "owner_leads";
      const data = {
        ...snapshot,
        ownership:
          status === "unavailable"
            ? null
            : {
                ...ownership,
                status,
                leader_coldkey: current ? owner : leader,
                leader_percent: current ? 17.5 : 20,
                gap_alpha: current ? 5 : -20,
              },
      };
      await page.route("**/api/v1/subnets/19/conviction*", (route) =>
        route.fulfill({ json: { ok: true, data } }),
      );
      await gotoThroughRestart(page, "/subnets/19#ownership");
      const section = page.locator("#ownership");
      await section.scrollIntoViewIfNeeded();
      await expect(section).toContainText(message);
      if (current) await expect(section).not.toContainText("Challenger");
      if (!data.ownership) await expect(section).not.toContainText("No active locks");
    });
  }
});
