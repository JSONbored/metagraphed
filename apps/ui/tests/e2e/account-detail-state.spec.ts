import { expect, test } from "@playwright/test";
import { decodeSs58, encodeSs58 } from "@jsonbored/chain-summaries";
import { gotoThroughRestart } from "./server-restart";

const SS58 = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const ROUTE = `/accounts/${SS58}`;

test.describe("testnet account activity", () => {
  test.use({ serviceWorkers: "block" });

  test("keeps an alternate SS58 address on Testnet and shows unavailable history", async ({
    page,
  }) => {
    const pubkey = decodeSs58(SS58)?.pubkey;
    if (!pubkey) throw new Error("The account fixture must decode to a public key.");
    const alternate = encodeSs58(pubkey, 2);
    if (!alternate) throw new Error("The account fixture must have an alternate SS58 encoding.");
    expect(alternate).not.toBe(SS58);

    await page.addInitScript(() => localStorage.setItem("metagraphed:network", "testnet"));
    const requests = new Set<string>();
    await page.route(
      /\/api\/v1\/(?:testnet\/)?accounts\/[^/]+\/(?:events|extrinsics)(?:\?|$)/,
      (route) => {
        const path = new URL(route.request().url()).pathname;
        requests.add(path);
        return route.fulfill({
          status: 404,
          headers: { "access-control-allow-origin": "*" },
          json: {
            ok: false,
            error: { code: "not_found", message: "Account history is only available on Mainnet." },
            meta: { network: "testnet" },
          },
        });
      },
    );

    await gotoThroughRestart(page, `/accounts/${alternate}`);
    const overview = page.locator("#overview");
    await expect(overview.getByText("Testnet", { exact: true })).toBeVisible();
    await expect(overview.getByText(alternate, { exact: true })).toBeVisible();
    const activity = page.locator("#activity");
    await activity.scrollIntoViewIfNeeded();
    await expect(activity.getByText("Not published for Testnet", { exact: true })).toBeVisible();
    await activity.getByLabel("View").selectOption("calls");
    await expect(activity.getByText("Not published for Testnet", { exact: true })).toBeVisible();
    expect([...requests].sort()).toEqual([
      `/api/v1/testnet/accounts/${alternate}/events`,
      `/api/v1/testnet/accounts/${alternate}/extrinsics`,
    ]);
  });
});

test.describe("account detail query states", () => {
  test("copies the account address and keeps a local watchlist without a wallet", async ({
    context,
    page,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await gotoThroughRestart(page, ROUTE);
    const overview = page.locator("#overview");
    await overview.getByRole("button", { name: "Copy account address" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SS58);

    const watch = overview.getByRole("button", { name: "Watch account" });
    await expect(watch).toHaveAttribute("aria-pressed", "false");
    await watch.click();
    await expect(watch).toHaveAttribute("aria-pressed", "true");
    await gotoThroughRestart(page, "/settings#wallet");
    await page.getByRole("link", { name: new RegExp(SS58) }).click();
    await expect(watch).toHaveAttribute("aria-pressed", "true");
    await watch.click();
    await expect(watch).toHaveAttribute("aria-pressed", "false");
  });

  test("defers below-fold account evidence while preserving its real loading geometry", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    const requested: string[] = [];
    let release: (() => void) | undefined;
    const continueReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/v1/accounts/${SS58}/*`, async (route) => {
      requested.push(new URL(route.request().url()).pathname);
      await continueReads;
      await route.continue();
    });

    await gotoThroughRestart(page, ROUTE);

    const positions = page.getByRole("table", { name: "Recorded ties by subnet" });
    const flow = page.getByRole("group", { name: "Stake moved per subnet" });
    const counterparties = page.getByRole("group", {
      name: "Transfer counterparties by volume moved",
    });
    const activity = page.getByRole("table", { name: "Account events" });
    const keys = page.getByRole("group", { name: "Related keys" });

    await expect(positions.locator(".mg-dt-skeleton")).toHaveCount(8);
    await expect(flow).toHaveAttribute("aria-busy", "true");
    await expect(counterparties).toHaveAttribute("aria-busy", "true");
    await expect(activity.locator(".mg-dt-skeleton")).toHaveCount(8);
    await expect(keys).toHaveAttribute("aria-busy", "true");
    await expect(counterparties.locator(".mg-rails-row--skeleton")).toHaveCount(6);
    await expect(keys.locator(".mg-rank-grid-row--skeleton")).toHaveCount(4);
    await expect(
      page.getByText("gross transfer volume by counterparty · chain-direct"),
    ).toBeVisible();
    await expect(page.getByText("No positions recorded for this account.")).toHaveCount(0);
    await expect(page.getByText("No transfers recorded for this account.")).toHaveCount(0);
    expect(requested).not.toContain(`/api/v1/accounts/${SS58}/counterparties`);
    expect(requested).not.toContain(`/api/v1/accounts/${SS58}/events`);
    expect(requested).not.toContain(`/api/v1/accounts/${SS58}/children`);
    expect(requested).not.toContain(`/api/v1/accounts/${SS58}/parents`);

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);

    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    await page
      .locator("#counterparties")
      .evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(counterparties).toHaveAttribute("aria-busy", "true");
    await expect.poll(() => requested).toContain(`/api/v1/accounts/${SS58}/counterparties`);

    const completedReads = [...new Set(requested)].map((path) =>
      page.waitForResponse((response) => new URL(response.url()).pathname === path),
    );
    release?.();
    await Promise.all(completedReads);
    await expect(positions.locator(".mg-dt-skeleton")).toHaveCount(0);
    await expect(counterparties).not.toHaveAttribute("aria-busy", "true");
    await expect(positions.getByRole("link", { name: "Apex", exact: true })).toBeVisible();
    await expect(positions.getByRole("link", { name: "Apex", exact: true })).toHaveAttribute(
      "href",
      "/subnets/1",
    );
  });

  for (const width of [375, 768, 1280]) {
    for (const theme of ["light", "dark"]) {
      test(`separates pending childkeys from active ties at ${width}px in ${theme}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width, height: 812 });
        await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
        const child = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
        const entry = { child, proportion: "0", proportion_fraction: 0 };
        await page.route(`**/api/v1/accounts/${SS58}/children`, (route) =>
          route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                account: SS58,
                subnets: null,
                observation: {
                  block_number: 9730748,
                  block_hash: "0x" + "ef".repeat(32),
                  spec_version: 507,
                  checked_netuids: [137, 513],
                },
                pending_updates: [
                  { netuid: 137, kind: "clear", cool_down_block: 9734997, entries: [] },
                  { netuid: 513, kind: "replace", cool_down_block: 9735559, entries: [entry] },
                ],
              },
              meta: {},
            },
          }),
        );
        await gotoThroughRestart(page, ROUTE);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const keys = page.locator("#keys");
        await keys.scrollIntoViewIfNeeded();
        const table = keys.getByRole("table", { name: "Pending childkey changes" });
        await expect(table).toBeVisible();
        await expect(keys).not.toContainText("No hotkey, child, or parent tie recorded");
        await expect(keys.getByRole("link", { name: "block 9,730,748" })).toHaveAttribute(
          "href",
          "/blocks/9730748",
        );
        const clear = table.getByRole("row").filter({ hasText: "Clear children" });
        await expect(clear).toContainText("9,734,997");
        await expect(clear.getByRole("link", { name: "SN137" })).toHaveAttribute(
          "href",
          "/subnets/137",
        );
        const toggle = clear.getByRole("button", { name: "Expand row" });
        await toggle.focus();
        await page.keyboard.press("Enter");
        await expect(table).toContainText("An empty pending entry counts");
        await expect(table).toContainText("Only a SetChildren event confirms application");
        await table.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await testInfo.attach(`pending-childkeys-${width}-${theme}`, {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        await clear.getByRole("button", { name: "Collapse row" }).click();
        const replace = table.getByRole("row").filter({ hasText: "Replace children" });
        await replace.getByRole("button", { name: "Expand row" }).click();
        await expect(table).toContainText("0% of stake weight");
        await expect(table.locator(`a[href="/accounts/${child}"]`)).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      });

      test(`marks partial Root claim previews at ${width}px in ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 812 });
        await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
        const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
        const otherHotkey = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y";
        const position = {
          beta: "1",
          beta_total: "10",
          value_tao: "1000000000",
          spot_value_tao: "1000000000",
        };
        await page.route(`**/api/v1/accounts/${SS58}/baskets`, (route) =>
          route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                block_number: 9699630,
                positions: [
                  { ...position, hotkey },
                  { ...position, hotkey: otherHotkey },
                ],
                claim_previews: [
                  { hotkey, redeemable_tao: "3000000000", forfeited_tao_est: "2000000000" },
                ],
                beta_positions_complete: true,
              },
              meta: {},
            },
          }),
        );

        await gotoThroughRestart(page, ROUTE);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const rootClaim = page.locator("#baskets");
        await rootClaim.scrollIntoViewIfNeeded();
        await expect(
          rootClaim.getByText("Claim preview incomplete for this account"),
        ).toBeVisible();
        const legend = rootClaim.locator(".mg-section-legend");
        for (const label of ["Claimable now", "Forfeited if claimed now"]) {
          await expect(
            legend.locator(".mg-fact").filter({ hasText: label }).locator(".mg-fact-value"),
          ).toHaveText("—");
        }
        const table = rootClaim.getByRole("table", { name: /Root basket positions and claim/ });
        await expect(table.getByText("3.00τ", { exact: true })).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
      });
    }
  }

  test("keeps unavailable account records actionable rather than calling them empty", async ({
    page,
  }) => {
    let shouldFail = true;
    // `*` stops at a slash, so the two-segment balance history path is named.
    await page.route(`**/api/v1/accounts/${SS58}/balance/history`, async (route) => {
      if (!shouldFail) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "fixture_failure", message: "Account detail fixture failed" },
        }),
      });
    });
    await page.route(`**/api/v1/accounts/${SS58}/*`, async (route) => {
      if (!shouldFail) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "fixture_failure", message: "Account detail fixture failed" },
        }),
      });
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, ROUTE);

    await expect(page.getByText("Couldn't load position snapshots")).toBeVisible();
    await expect(page.getByText("Couldn't load stake movement")).toBeVisible();
    await expect(page.getByText("Couldn't load balance history")).toBeVisible();
    await expect(page.getByText("Couldn't load transfer counterparties")).toHaveCount(0);
    await expect(page.getByText("Couldn't load account events")).toHaveCount(0);
    await expect(page.getByText("Couldn't load related key relationships")).toHaveCount(0);

    await page.locator("#counterparties").scrollIntoViewIfNeeded();
    await expect(page.getByText("Couldn't load transfer counterparties")).toBeVisible();

    await page.locator("#activity").scrollIntoViewIfNeeded();
    await expect(page.getByText("Couldn't load account events")).toBeVisible();

    await page.locator("#keys").scrollIntoViewIfNeeded();
    await expect(page.getByText("Couldn't load related key relationships")).toBeVisible();
    // Each failed section shows its own alert, once. How many sections below
    // the keys have loaded by now depends on the viewport's lookahead, so the
    // sections are named rather than counted.
    for (const subject of [
      "position snapshots",
      "stake movement",
      "balance history",
      "transfer counterparties",
      "account events",
      "related key relationships",
    ]) {
      await expect(page.getByRole("alert").filter({ hasText: subject })).toHaveCount(1);
    }
    await expect(page.getByText(/no balance (recorded|history captured)/i)).toHaveCount(0);
    await expect(page.getByText("No positions recorded for this account.")).toHaveCount(0);
    await expect(page.getByText("No transfers recorded for this account.")).toHaveCount(0);
    await expect(page.getByText("No account events were returned.")).toHaveCount(0);

    shouldFail = false;
    const positionsError = page.getByRole("alert").filter({ hasText: "position snapshots" });
    await positionsError.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(positionsError).toHaveCount(0);
    await expect(page.getByRole("table", { name: "Recorded ties by subnet" })).toBeVisible();
  });

  test("keeps relationships without accepting unqualified position amounts or shares", async ({
    page,
  }) => {
    await page.route(`**/api/v1/accounts/${SS58}/positions`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({
          ok: true,
          data: {
            ss58: SS58,
            captured_at: "2026-07-05T00:00:00Z",
            position_count: 4,
            total_stake_alpha: 100,
            positions: [
              { hotkey: "5A", netuid: 1, stake_tao: 10, share_fraction: 0.1 },
              { hotkey: "5B", netuid: 1, stake_tao: 30, share_fraction: 0.2 },
              { hotkey: "5A", netuid: 2, stake_tao: 60, share_fraction: 0.3 },
              { hotkey: "5C", netuid: 3, stake_tao: null, share_fraction: null },
            ],
          },
          meta: {},
        }),
      }),
    );
    await gotoThroughRestart(page, ROUTE);
    const positions = page.locator("#positions");
    const table = positions.getByRole("table", { name: "Recorded ties by subnet" });
    await expect(table.locator("tbody tr")).toHaveCount(3);
    await expect(table.locator("tbody tr").first().getByRole("cell").last()).toHaveText("2");
    await expect(table).not.toContainText("α");
    await expect(table).not.toContainText("τ");
    await expect(table).not.toContainText("%");
    await expect(positions.getByText("Share of holdings", { exact: true })).toHaveCount(0);
    await expect(positions.locator("[data-mg-rails]")).toHaveCount(0);
    // Staked value is the address's own pool-backed stake from its portfolio
    // (0 for this coldkey), never a sum of the legacy position weights (100).
    const staked = page.locator(".mg-fact").filter({ hasText: "Staked value" });
    await expect(staked).toContainText("0.0000τ");
    await expect(staked).not.toContainText("100");
    await expect(page.getByText("Balance (free + reserved)", { exact: true })).toBeVisible();
    await expect(positions).toContainText("Pool-backed stake breakdown unavailable.");
    await expect(positions).toContainText("Recorded ties describe account-to-hotkey relationships");
    await expect(positions.getByRole("table", { name: /Stake by subnet/ })).toHaveCount(0);
    await positions.getByRole("button", { name: "Show recorded relationships (4)" }).click();
    const relationships = positions.getByRole("table", { name: "Recorded position relationships" });
    await expect(relationships).toContainText("Hotkey");
    await expect(relationships).not.toContainText("Share");
    await expect(relationships).not.toContainText("α");
    await expect(relationships).not.toContainText("τ");
  });

  for (const { width, height } of [
    { width: 375, height: 812 },
    { width: 768, height: 1024 },
    { width: 1280, height: 800 },
  ]) {
    for (const theme of ["light", "dark"]) {
      test(`traces watch-only events and signed calls at ${width}px in ${theme}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
        const cursor = "1796947728000.9695293.177";
        const signedCursor = "1796947728000.9695293.8";
        const extrinsicPath = "/extrinsics/9639502-15";
        await page.route(`**/api/v1/accounts/${SS58}/events?*`, (route) => {
          const next = new URL(route.request().url()).searchParams.get("cursor") === cursor;
          const events = next
            ? [
                {
                  block_number: 9639502,
                  event_index: 52,
                  event_kind: "Transfer",
                  extrinsic_index: 15,
                },
              ]
            : [
                {
                  block_number: 9695293,
                  event_index: 178,
                  event_kind: "Deposit",
                  extrinsic_index: 0,
                },
                {
                  block_number: 9695293,
                  event_index: 177,
                  event_kind: "Deposit",
                  extrinsic_index: null,
                },
              ];
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: { ss58: SS58, events, next_cursor: next ? null : cursor },
              meta: {},
            },
          });
        });
        await page.route(`**/api/v1${extrinsicPath}*`, (route) =>
          route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                extrinsic: {
                  block_number: 9639502,
                  extrinsic_index: 15,
                  extrinsic_hash:
                    "0xc976dd456efe68dcd69fdeed5a77a247d2517cf81db19ec168b360a8f61202b4",
                  signer: SS58,
                  call_module: "Balances",
                  call_function: "transfer_allow_death",
                  success: true,
                },
                events: [],
              },
            },
          }),
        );
        await page.route(`**/api/v1/accounts/${SS58}/extrinsics?*`, (route) => {
          const next = new URL(route.request().url()).searchParams.get("cursor") === signedCursor;
          return route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                ss58: SS58,
                next_cursor: next ? null : signedCursor,
                extrinsics: [
                  {
                    block_number: next ? 9695292 : 9695293,
                    extrinsic_index: next ? 5 : 8,
                    signer: SS58,
                    call_module: next ? "Identity" : "Commitments",
                    call_function: next ? "set_identity" : "set_commitment",
                    success: true,
                  },
                ],
              },
            },
          });
        });

        await gotoThroughRestart(page, ROUTE);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const overview = page.locator("#overview");
        await expect(overview.getByText("Mainnet", { exact: true })).toBeVisible();
        await expect(overview.getByText(SS58, { exact: true })).toBeVisible();
        const sections = page.getByRole("navigation", { name: "Sections" });
        await expect(sections.getByRole("link")).toHaveText([
          "Overview",
          "Positions",
          "Activity",
          "Participation",
        ]);
        await sections.getByRole("link", { name: "Activity" }).click();
        await expect(page).toHaveURL(/#activity$/);
        const activity = page.locator("#activity");
        await activity.scrollIntoViewIfNeeded();
        await expect(activity.getByRole("link", { name: "#0", exact: true })).toHaveAttribute(
          "href",
          "/extrinsics/9695293-0",
        );
        await expect(activity.locator('a[href^="/extrinsics/"]')).toHaveCount(1);
        await expect(activity.locator('a[href="/blocks/9695293"]')).toHaveCount(2);

        const more = activity.getByRole("button", { name: "Load more", exact: true });
        await more.click();
        const extrinsic = activity.getByRole("link", { name: "#15", exact: true });
        await expect(extrinsic).toHaveAttribute("href", extrinsicPath);
        await expect(more).toHaveCount(0);

        const view = activity.getByLabel("View");
        await view.selectOption("calls");
        const calls = activity.getByRole("table", { name: /Signed calls/ });
        const commitment = calls.getByRole("link", { name: "Commitments.set_commitment" });
        await expect(commitment).toHaveAttribute("href", "/extrinsics/9695293-8");
        await expect(extrinsic).toHaveCount(0);
        await more.click();
        await expect(calls.getByRole("link", { name: "Identity.set_identity" })).toHaveAttribute(
          "href",
          "/extrinsics/9695292-5",
        );
        await expect(commitment).toBeVisible();
        await expect(more).toHaveCount(0);
        await view.selectOption("events");
        await expect(extrinsic).toHaveAttribute("href", extrinsicPath);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);

        await extrinsic.click();
        await expect(page).toHaveURL(new RegExp(`${extrinsicPath}$`));
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(
          "Balances.transfer_allow_death",
        );
      });

      test(`keeps Root-only activity distinct from absent position records at ${width}px in ${theme}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        await page.addInitScript((value) => localStorage.setItem("mg-theme", value), theme);
        await page.route(`**/api/v1/accounts/${SS58}/positions`, (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "access-control-allow-origin": "*" },
            body: JSON.stringify({
              ok: true,
              data: {
                ss58: SS58,
                captured_at: "2026-07-05T00:00:00Z",
                position_count: 0,
                total_stake_alpha: 0,
                positions: [],
              },
              meta: {},
            }),
          }),
        );
        await page.route(`**/api/v1/accounts/${SS58}/portfolio`, (route) =>
          route.fulfill({
            headers: { "access-control-allow-origin": "*" },
            json: {
              ok: true,
              data: {
                ss58: SS58,
                capital_source: "stake_pools",
                total_stake_tao: null,
                stake_captured_at: "2026-07-06T14:00:00Z",
                stake_breakdown: {
                  root_stake_tao: 12.5,
                  alpha_stake_tao: null,
                  subnets: [
                    {
                      netuid: 1,
                      hotkey_count: 2,
                      stake_alpha: 8.5,
                      stake_tao: 4.25,
                      priced_at: "2026-07-06T00:00:00Z",
                    },
                    {
                      netuid: 2,
                      hotkey_count: 1,
                      stake_alpha: 3,
                      stake_tao: null,
                      priced_at: null,
                    },
                  ],
                },
                positions: [],
              },
              meta: {},
            },
          }),
        );
        await page.route(`**/api/v1/accounts/${SS58}/stake-flow?*`, (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "access-control-allow-origin": "*" },
            body: JSON.stringify({
              ok: true,
              data: {
                ss58: SS58,
                window: "30d",
                total_staked_tao: 25,
                total_unstaked_tao: 0,
                net_flow_tao: 25,
                gross_flow_tao: 25,
                direction: "accumulating",
                subnet_count: 1,
                subnets: [{ netuid: 0, staked_tao: 25, unstaked_tao: 0 }],
              },
              meta: {},
            }),
          }),
        );

        await gotoThroughRestart(page, ROUTE);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const positions = page.locator("#positions");
        await expect(positions).toContainText(
          "No position relationships recorded in this response.",
        );
        await expect(positions).toContainText(
          "Recorded ties describe account-to-hotkey relationships",
        );
        await expect(positions).toContainText("Relationship snapshot");
        await expect(positions).toContainText("Stake snapshot 7/6/2026, 2:00:00 PM UTC");
        await expect(positions).toContainText("1 of 2 held subnets priced");
        await expect(positions).not.toContainText("Share of holdings");
        const stakeTable = positions.getByRole("table", { name: /Stake by subnet/ });
        const priced = stakeTable
          .locator("tbody tr")
          .filter({ has: page.locator('a[href="/subnets/1"]') });
        await expect(priced.locator("td").nth(1)).toHaveText("8.5 α");
        await expect(priced.locator("td").nth(2)).toHaveText("4.25τ");
        await expect(priced.locator("td").nth(3)).toHaveText("2");
        await expect(priced.locator("td").nth(4)).toHaveText("7/6/2026, 12:00:00 AM UTC");
        const unpriced = stakeTable
          .locator("tbody tr")
          .filter({ has: page.locator('a[href="/subnets/2"]') });
        await expect(unpriced.locator("td").nth(1)).toHaveText("3 α");
        await expect(unpriced.locator("td").nth(2)).toHaveText("—");
        await expect(unpriced.locator("td").nth(4)).toHaveText("—");
        const root = positions.locator(".mg-fact").filter({ hasText: "Root principal" });
        await expect(root.locator(".mg-fact-value")).toHaveText("12.5τ");
        const subnetValue = positions.locator(".mg-fact").filter({ hasText: "Subnet stake value" });
        await expect(subnetValue.locator(".mg-fact-value")).toHaveText("—");
        const capital = page.locator(".mg-fact").filter({ hasText: "Staked value" });
        await expect(capital.locator(".mg-fact-value")).toHaveText("—");
        await expect(page.locator('#flow a[href="/subnets/0"]')).toBeVisible();
        await expect(page.getByText("No positions recorded for this account.")).toHaveCount(0);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
      });
    }
  }

  test("shows empty holdings and activity for a new watch-only address", async ({ page }) => {
    const ss58 = encodeSs58(
      Uint8Array.from({ length: 32 }, (_, index) => index),
      42,
    );
    if (!ss58) throw new Error("The new account fixture must have a valid address.");
    const source = `/api/v1/accounts/${ss58}`;
    const responses: Record<string, object | undefined> = {
      [source]: { event_count: 0, event_kinds: [], registrations: [], recent_events: [] },
      [`${source}/portfolio`]: {
        capital_source: "stake_pools",
        total_stake_tao: 0,
        stake_captured_at: "2026-12-11T14:00:00Z",
        stake_breakdown: { root_stake_tao: 0, alpha_stake_tao: 0, subnets: [] },
        positions: [],
      },
      [`${source}/positions`]: { position_count: 0, positions: [] },
      [`${source}/events`]: { events: [], next_cursor: null },
      [`${source}/extrinsics`]: { extrinsics: [], next_cursor: null },
    };
    await page.route(new RegExp(`${source}(?:[/?]|$)`), (route) => {
      const data = responses[new URL(route.request().url()).pathname];
      if (!data) return route.continue();
      return route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: { ok: true, data: { ss58, ...data }, meta: {} },
      });
    });

    await gotoThroughRestart(page, `/accounts/${ss58}`);
    const positions = page.locator("#positions");
    await expect(positions.getByText(/Stake snapshot .*No subnet stake/)).toBeVisible();
    await expect(page.locator("#activity, #positions").first()).toHaveId("activity");
    await expect(
      positions.getByText("No position relationships recorded in this response."),
    ).toBeVisible();
    const activity = page.locator("#activity");
    await activity.scrollIntoViewIfNeeded();
    await expect(activity.getByText("No account events were returned.")).toBeVisible();
    await activity.getByLabel("View").selectOption("calls");
    await expect(
      activity.getByText("No signed calls were returned for this address."),
    ).toBeVisible();
  });

  test("does not report empty holdings when a successful response declines coverage", async ({
    page,
  }) => {
    await page.route(`**/api/v1/accounts/${SS58}/positions`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({
          ok: true,
          data: {
            ss58: SS58,
            captured_at: null,
            position_count: 0,
            total_stake_alpha: 0,
            positions: [],
            degraded: {
              reason: "positions_unpriceable",
              snapshot_captured_at: "2026-07-01T00:00:00Z",
              latest_stake_event_at: null,
            },
          },
          meta: {},
        }),
      }),
    );
    await gotoThroughRestart(page, ROUTE);
    await expect(page.locator("#positions").getByRole("status")).toHaveText(
      "Position relationship coverage is unavailable.",
    );
    await expect(page.locator("#activity, #positions").first()).toHaveId("positions");
    await expect(
      page.locator(".mg-fact").filter({ hasText: "Recorded ties / subnets" }),
    ).toContainText("—");
    await expect(
      page.getByText("No position relationships recorded in this response."),
    ).toHaveCount(0);
    await page.locator("#keys").scrollIntoViewIfNeeded();
    await expect(page.locator("#keys")).toContainText(
      "Incomplete position coverage · returned relationships only",
    );
  });

  test("keeps retained Root basket shares separate from zero Root principal", async ({ page }) => {
    const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
    await page.route(`**/api/v1/accounts/${SS58}/portfolio`, (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: {
            ss58: SS58,
            capital_source: "stake_pools",
            total_stake_tao: 0,
            stake_captured_at: "2026-12-11T14:00:00Z",
            stake_breakdown: { root_stake_tao: 0, alpha_stake_tao: 0, subnets: [] },
            positions: [],
          },
        },
      }),
    );
    await page.route(`**/api/v1/accounts/${SS58}/baskets`, (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: {
            block_number: 9_699_630,
            beta_positions_complete: true,
            positions: [
              {
                hotkey,
                beta: "1",
                beta_total: "10",
                value_tao: "4000000000",
                spot_value_tao: "5000000000",
              },
            ],
          },
        },
      }),
    );

    await gotoThroughRestart(page, ROUTE);
    const rootPrincipal = page.locator("#positions .mg-fact").filter({ hasText: "Root principal" });
    await expect(rootPrincipal.locator(".mg-fact-value")).toHaveText(/^0(?:\.0+)?τ$/);
    const baskets = page.locator("#baskets");
    await baskets.scrollIntoViewIfNeeded();
    const positions = baskets.getByRole("table", { name: /Root basket positions and claim/ });
    await expect(positions.locator(`a[href="/validators/${hotkey}"]`)).toBeVisible();
    await expect(positions.getByText(/^4(?:\.0+)?τ$/)).toBeVisible();
    await expect(baskets.getByText("This account holds no Root basket position.")).toHaveCount(0);
  });
});
