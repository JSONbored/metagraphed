import { expect, test } from "@playwright/test";
import {
  burnedEmission,
  emissionRecipients,
  fewRecipients,
  reviewedTreasury,
} from "./fixtures/emission-recipients.ts";
import { gotoThroughRestart } from "./server-restart.ts";

const DELAYED_READS = [
  "**/api/v1/subnets/19/ohlc*",
  "**/api/v1/subnets/19/history*",
  "**/api/v1/subnets/19/event-summary*",
  "**/api/v1/subnets/19/validators*",
  "**/api/v1/subnets/19/surfaces*",
  "**/api/v1/subnets/19/uptime*",
  "**/api/v1/subnets/19/emission-recipients*",
  "**/api/v1/economics*",
  "**/api/v1/domains*",
];

test.describe("Subnet detail secondary query states", () => {
  test("groups subnet work and preserves evidence links across navigation", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 900 });
    await gotoThroughRestart(page, "/subnets/19#activity");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);

    const navigation = page.getByRole("navigation", { name: "Sections", exact: true });
    await expect(navigation.getByRole("link")).toHaveText([
      "Overview",
      "Market & stake",
      "Participants",
      "Activity",
      "Ownership",
      "Build & API",
    ]);
    const anchors = await page
      .locator("[data-mg-page] > [id]")
      .evaluateAll((nodes) => nodes.map((node) => node.id));
    expect(anchors).toEqual([
      "overview",
      "momentum",
      "emission-split",
      "peers",
      "validators",
      "activity",
      "ownership",
      "surfaces",
    ]);
    await expect(page.locator("#pool")).toHaveCount(1);

    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(navigation).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      }
    }

    await navigation.getByRole("link", { name: "Build & API" }).click();
    await expect(page).toHaveURL(/#surfaces$/);
    await expect(page.locator("#surfaces-heading")).toBeInViewport();
    await page.goBack();
    await expect(page).toHaveURL(/#activity$/);
    await navigation.getByRole("link", { name: "Overview" }).click();
    await expect(page).toHaveURL(/#overview$/);
    await expect(page.locator("#overview h1")).toBeInViewport();
  });

  test("links overview evidence to the matching section of its topic page", async ({ page }) => {
    // The fixtures hold no metagraph for this subnet, and that page needs one.
    await page.route("**/api/v1/subnets/19/metagraph*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: { ok: true, data: { netuid: 19, neuron_count: 1, neurons: [{ uid: 0 }] } },
      }),
    );
    await gotoThroughRestart(page, "/subnets/19#weight-similarity");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    for (const [id, topic] of [
      ["weight-similarity", "weights"],
      ["weight-delegates", "weights"],
      ["mechanisms", "statistics"],
      ["gamma", "statistics"],
      ["owner-insiders", "holders"],
      ["alpha-pools", "holders"],
      ["baskets", "holders"],
      ["participation", "registrations"],
      ["timeline", "registrations"],
      ["services", "metagraph"],
      ["commitments", "metagraph"],
    ]) {
      const link = page.locator(`#${id} a`);
      const target = `/subnets/19/${topic}#${id}`;
      await expect(link).toHaveAttribute("href", target);
      await link.click();
      await expect(page).toHaveURL(target);
      await expect(page.locator(`#${id}-heading`)).toBeVisible();
      await page.goBack();
    }
  });

  test("keeps missing price days open in the subnet chart", async ({ page }) => {
    const candles = [
      { bucket_start: Date.UTC(2026, 11, 7), close: 0.12 },
      { bucket_start: Date.UTC(2026, 11, 8), close: 0.14 },
      { bucket_start: Date.UTC(2026, 11, 10), close: 0.15 },
    ];
    await page.route("**/api/v1/subnets/19/ohlc*", (route) =>
      route.fulfill({ json: { ok: true, data: { netuid: 19, candles } } }),
    );
    await gotoThroughRestart(page, "/subnets/19");
    const chart = page.locator("#momentum [data-mg-line]");
    await expect(chart.locator(".mg-line-active")).toHaveAttribute(
      "d",
      /^M[^M]* C[^M]* M[^M]* h0$/,
    );
    await expect(chart.locator(".mg-line-hit")).toHaveCount(3);
  });

  test("draws where the emission goes, and links its bars, table, days and evidence", async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoThroughRestart(page, "/subnets/19");
    const section = page.locator("#emission-split");
    await expect(
      section.getByText(/^Of every 100 alpha this subnet emits, 41 go to validators/),
    ).toBeVisible();

    const whole = section.getByRole("img", { name: /^Subnet 19 emission by recipient: / });
    const miners = section.getByRole("img", { name: /^Subnet 19 miners by recipient: Treasury / });
    await expect(whole.locator("i")).toHaveCount(3);
    await expect(miners.locator("i")).toHaveCount(9);

    // One part has one colour in the bar, its row and every day.
    const segment = miners.locator('i[data-entity="treasury"]');
    const row = section.locator('tr.mg-dt-row[data-entity="treasury"]');
    const days = section.locator('.mg-stack-stack i[data-entity="treasury"]');
    await expect(days).toHaveCount(2);
    // Two days fit, so nothing is cut and no cue says there is more.
    await expect(section.locator("[data-mg-stack]")).not.toHaveAttribute("data-overflow", "true");
    const swatch = (locator: typeof segment) =>
      locator.evaluate((el) => (el as HTMLElement).style.getPropertyValue("--swatch"));
    const color = await swatch(segment);
    expect(color).toBe("var(--chart-10)");
    expect(await swatch(row.locator(".mg-swatch"))).toBe(color);
    expect(await swatch(days.first())).toBe(color);
    await segment.hover();
    await expect(row).toHaveAttribute("data-active", "true");
    await expect(section.locator("[data-mg-tooltip]")).toContainText("Treasury");
    await page.mouse.move(0, 0);

    // Every colour drawn is a row's mark.
    const swatches = (selector: string) =>
      section
        .locator(selector)
        .evaluateAll((elements) => [
          ...new Set(elements.map((el) => (el as HTMLElement).style.getPropertyValue("--swatch"))),
        ]);
    const marks = await swatches("tr.mg-dt-row .mg-swatch");
    expect(marks).toEqual(
      expect.arrayContaining(await swatches(".mg-composition-bar i, .mg-stack-stack i")),
    );

    // A row opens what stands behind it, and a transfer claims only itself.
    await row.getByRole("button", { name: "Treasury", exact: true }).click();
    await expect(section.getByText(/Received 20\.0% of the emission in this period/)).toBeVisible();
    await section
      .getByRole("button", { name: "Received TAO or stake from the owner", exact: true })
      .click();
    await expect(section.getByText(/A transfer proves only itself/)).toBeVisible();
    await expect(section.getByText(/2 direct TAO transfers from the owner/)).toBeVisible();

    await section.getByRole("radio", { name: "Validators" }).click();
    await expect(
      section.getByRole("img", { name: /^Subnet 19 validators by recipient: / }).locator("i"),
    ).toHaveCount(2);
    await expect(miners).toHaveCount(0);

    const month = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === "/api/v1/subnets/19/emission-recipients" &&
        url.searchParams.get("window") === "30d"
      );
    });
    await section.getByLabel("Emission period").getByRole("radio", { name: "30d" }).click();
    await month;
    await expect(whole).toBeVisible();
    await section.getByRole("radio", { name: "Miners" }).click();
    await expect(miners).toBeVisible();

    const table = section.getByRole("table", { name: /^SN19 emission by recipient/ });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await page.mouse.move(0, 0);
        await expect(whole).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        // A label over a bar is whole or is not there.
        const cut = await section.locator("span.truncate").evaluateAll((labels) =>
          labels
            .filter((label) => label.scrollWidth > label.clientWidth + 1)
            .map((label) => label.textContent)
            .filter((text) => /\d%$/.test(text ?? "")),
        );
        expect(cut).toEqual([]);
        // The table is the legend: every row shows its mark, its whole name and
        // its share before anything is scrolled.
        const rows = await table.locator("tbody tr.mg-dt-row").evaluateAll((elements) =>
          elements.map((row) => {
            const name = row.querySelector<HTMLElement>(".mg-dt-rowbutton");
            return {
              text: name?.textContent ?? "",
              cut:
                !name ||
                name.scrollWidth > name.clientWidth + 1 ||
                name.scrollHeight > name.clientHeight + 1,
              mark: row.querySelector(".mg-swatch")?.getBoundingClientRect().width ?? 0,
              shareEnds: row.children[1]!.getBoundingClientRect().right,
              figureCut: [...row.children]
                .slice(1)
                .some((cell) => cell.scrollWidth > cell.clientWidth + 1),
              height: row.getBoundingClientRect().height,
            };
          }),
        );
        expect(rows).toHaveLength(14);
        expect(
          rows.filter((row) => row.cut || row.figureCut || row.mark < 6 || row.shareEnds > width),
        ).toEqual([]);
        const heights = rows.map((row) => row.height);
        expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(4);
        // Kept with the run, to look at what the assertions cannot judge.
        await section.screenshot({
          path: testInfo.outputPath(`emission-${colorScheme}-${width}.png`),
          style: "header, nav { visibility: hidden !important; }",
        });
      }
    }
    // A row's evidence keeps to the screen while the table scrolls sideways.
    await page.setViewportSize({ width: 375, height: 900 });
    await row.getByRole("button", { name: "Treasury", exact: true }).click();
    const evidence = section.getByText(/Received 20\.0% of the emission in this period/);
    await expect(evidence).toBeVisible();
    const box = (await evidence.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  });

  for (const { shape, label, emission, miners, name } of [
    {
      shape: "a subnet that pays miners nothing, with no name in its record",
      label: undefined,
      emission: burnedEmission(19),
      miners: /No account was paid in this period\./,
      name: /The record holds no name from the source for this recipient/,
    },
    {
      shape: "a subnet that pays the treasury its source names",
      label: "treasury",
      emission: emissionRecipients(19),
      miners: /60 accounts were paid in this period\./,
      name: /The source calls this recipient “treasury”/,
    },
  ]) {
    test(`claims only what is known of ${shape}`, async ({ page }) => {
      const headers = { "access-control-allow-origin": "*" };
      await page.route("**/api/v1/subnets/19/emission-recipients*", (route) =>
        route.fulfill({ headers, json: { ok: true, data: emission } }),
      );
      await page.route("**/api/v1/subnets/19/treasury*", (route) =>
        route.fulfill({ headers, json: { ok: true, data: reviewedTreasury(19, label) } }),
      );
      await gotoThroughRestart(page, "/subnets/19");
      const section = page.locator("#emission-split");
      await section.getByRole("button", { name: "Miners", exact: true }).click();
      await expect(section.getByText(miners)).toBeVisible();
      await expect(section.getByText(/holds? incentive/)).toHaveCount(0);
      await section.getByRole("button", { name: "Treasury", exact: true }).click();
      await expect(section.getByText(name)).toBeVisible();
      await expect(section.getByText(/project's own/)).toHaveCount(0);
      await expect(section.getByText(/its pool's price at .* UTC\. A TAO is valued/)).toBeVisible();
    });
  }

  test("draws a subnet that pays few with only the rows it has", async ({ page }, testInfo) => {
    await page.route("**/api/v1/subnets/19/emission-recipients*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: { ok: true, data: fewRecipients(19) },
      }),
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await gotoThroughRestart(page, "/subnets/19");
    const section = page.locator("#emission-split");
    await expect(
      section.getByText(
        "Of every 100 alpha this subnet emits, 41 go to validators and their stakers, " +
          "41 to miners and 18 to the owner.",
      ),
    ).toBeVisible();
    await expect(section.locator("tbody tr.mg-dt-row")).toHaveCount(5);
    await expect(section.getByRole("button", { name: "Treasury", exact: true })).toHaveCount(0);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await page.mouse.move(0, 0);
        await section.screenshot({
          path: testInfo.outputPath(`few-${colorScheme}-${width}.png`),
          style: "header, nav { visibility: hidden !important; }",
        });
      }
    }
  });

  for (const width of [375, 1280]) {
    test(`keeps what follows in place when the emission read arrives at ${width}px`, async ({
      page,
    }) => {
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/v1/subnets/19/emission-recipients*", async (route) => {
        await held;
        await route.continue();
      });
      await page.setViewportSize({ width, height: 812 });
      await gotoThroughRestart(page, "/subnets/19");
      await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
      const section = page.locator("#emission-split");
      const height = () => section.evaluate((element) => element.getBoundingClientRect().height);
      await expect(section.locator(".mg-stack-col--skeleton")).toHaveCount(8);
      const pending = await height();
      release?.();
      await expect(section.getByText(/^Of every 100 alpha this subnet emits/)).toBeVisible();
      // Less than the margin at which a section below starts its own read.
      expect(Math.abs((await height()) - pending)).toBeLessThan(480);
    });
  }

  test("says a period with no epoch is unread instead of drawing it", async ({ page }) => {
    await page.route("**/api/v1/subnets/19/emission-recipients*", (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          ok: true,
          data: { ...emissionRecipients(19), epochs: null, parts: [], accounts: [], points: [] },
        },
      }),
    );
    await gotoThroughRestart(page, "/subnets/19");
    const section = page.locator("#emission-split");
    await expect(
      section.getByText("No epoch of this subnet could be read for this period."),
    ).toBeVisible();
    await expect(section.locator(".mg-composition-bar")).toHaveCount(0);
  });

  test("keeps below-fold evidence off the cold first read", async ({ page }) => {
    const deferredPaths = new Set([
      "/api/v1/subnets/19/surfaces",
      "/api/v1/subnets/19/event-summary",
      "/api/v1/subnets/19/cost-to-participate",
      "/api/v1/subnets/19/registrations",
      "/api/v1/subnets/19/deregistrations",
      "/api/v1/domains",
      "/api/v1/subnets/19/ownership-history",
    ]);
    const prematureReads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (deferredPaths.has(path)) prematureReads.push(path);
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, "/subnets/19");

    await expect(page.locator("#surfaces .mg-rails-row--skeleton")).toHaveCount(8);
    await expect(page.locator("#activity .mg-rails-row--skeleton")).toHaveCount(10);
    await expect(page.getByText("published surfaces · 90d probe uptime · registry")).toBeVisible();
    expect(prematureReads).toEqual([]);
  });

  test("defers below-fold evidence without losing its structured pending instruments", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    let release: (() => void) | undefined;
    const continueReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested: string[] = [];
    for (const pattern of DELAYED_READS) {
      await page.route(pattern, async (route) => {
        requested.push(new URL(route.request().url()).pathname);
        await continueReads;
        await route.continue();
      });
    }

    await gotoThroughRestart(page, "/subnets/19");

    await expect(page.locator("#surfaces .mg-rails-row--skeleton")).toHaveCount(8);
    await expect(page.locator("#activity .mg-rails-row--skeleton")).toHaveCount(10);
    await expect(page.locator("#peers .mg-rank-grid-row--skeleton")).toHaveCount(5);
    await expect(
      page.getByText("registry domain when available · otherwise neighboring emission rank"),
    ).toBeVisible();

    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    for (const [section, path] of [
      ["#surfaces", "/api/v1/subnets/19/surfaces"],
      ["#activity", "/api/v1/subnets/19/event-summary"],
      ["#peers", "/api/v1/domains"],
    ] as const) {
      await page
        .locator(section)
        .evaluate((element) => element.scrollIntoView({ block: "center" }));
      await expect.poll(() => requested.includes(path)).toBe(true);
    }

    const activity = page.getByRole("group", { name: "Subnet 19 events by kind, 30 days" });
    const activityCategories = page.getByRole("group", { name: "Events by category" });
    const momentum = page.locator("#sn-19-price .mg-line-plot");
    const emission = page.getByRole("status", { name: "Loading where emission goes" });
    const validators = page.getByRole("group", { name: "Subnet 19 validators by stake" });
    const surfaces = page.getByRole("group", { name: "Subnet 19 surface uptime over 90 days" });
    const peers = page.getByRole("group", { name: "Loading subnet peer comparison" });
    const comparable = page.getByRole("group", { name: "Loading comparable subnets" });

    await expect(activity).toHaveAttribute("aria-busy", "true");
    await expect(activityCategories).toHaveAttribute("aria-busy", "true");
    await expect(momentum).toHaveAttribute("aria-busy", "true");
    await expect(emission).toBeVisible();
    await expect(validators).toHaveAttribute("aria-busy", "true");
    await expect(surfaces).toHaveAttribute("aria-busy", "true");
    await expect(peers).toHaveAttribute("aria-busy", "true");
    await expect(comparable).toHaveAttribute("aria-busy", "true");
    await expect(activity.locator(".mg-rails-row--skeleton")).toHaveCount(10);
    await expect(activityCategories.locator(".mg-rank-grid-row--skeleton")).toHaveCount(4);
    await expect(validators.locator(".mg-rails-row--skeleton")).toHaveCount(10);
    await expect(surfaces.locator(".mg-rails-row--skeleton")).toHaveCount(8);
    await expect(peers.locator(".mg-rank-grid-row--skeleton")).toHaveCount(5);
    await expect(comparable.locator("li[aria-hidden='true']")).toHaveCount(4);
    await expect(page.getByText("Loading 30d event activity · chain-direct")).toBeVisible();
    await expect(
      page.getByText("Loading 30d price and stake readings · chain-direct"),
    ).toBeVisible();
    await expect(page.getByText("Loading validator records · chain-direct")).toBeVisible();
    await expect(page.getByText("Loading surfaces and 90d uptime · registry")).toBeVisible();
    await expect(page.getByText("loading subnet peer context", { exact: true })).toBeVisible();
    await expect(page.getByText(/0 events across 0 kinds/)).toHaveCount(0);
    await expect(page.getByText(/0 with a permit/)).toHaveCount(0);
    await expect(page.getByText(/0 of 0 probed/)).toHaveCount(0);
    await expect(page.getByText("no registry domain · ranked by emission share")).toHaveCount(0);

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);

    const completedReads = [...new Set(requested)].map((path) =>
      page.waitForResponse((response) => new URL(response.url()).pathname === path),
    );
    release?.();
    await Promise.all(completedReads);
    await expect(activity).not.toHaveAttribute("aria-busy", "true");
    await expect(activityCategories).not.toHaveAttribute("aria-busy", "true");
    await expect(momentum).not.toHaveAttribute("aria-busy", "true");
    await expect(emission).toHaveCount(0);
    await expect(validators).not.toHaveAttribute("aria-busy", "true");
    await expect(surfaces).not.toHaveAttribute("aria-busy", "true");
    await expect(peers).toHaveCount(0);
    await expect(comparable).toHaveCount(0);
    await expect(page.locator("#peers .mg-rank-grid")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator("#peers .mg-leaders")).not.toHaveAttribute("aria-busy", "true");
  });

  test("keeps a peer-data failure actionable and reserves emission fallback for a domain failure", async ({
    page,
  }) => {
    let economicsFails = true;
    let domainsFail = true;
    await page.route("**/api/v1/economics*", async (route) => {
      if (economicsFails) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "fixture_failure", message: "Peer economics fixture failed" },
          }),
        });
        return;
      }
      await route.continue();
    });
    await page.route("**/api/v1/domains*", async (route) => {
      if (domainsFail) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "fixture_failure", message: "Domain fixture failed" },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.setViewportSize({ width: 375, height: 812 });
    await gotoThroughRestart(page, "/subnets/19");

    const peerSection = page.locator("#peers");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    await peerSection.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const peerError = peerSection.getByRole("alert");
    await page.getByRole("button", { name: "refresh", exact: true }).click();
    await expect(peerError).toContainText("Couldn't load the subnet peer comparison");
    await expect(peerSection.getByRole("group", { name: "Emission neighbours" })).toHaveCount(0);

    economicsFails = false;
    domainsFail = false;
    await peerError.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(peerError).toHaveCount(0);
    await expect(peerSection.getByRole("group", { name: "Emission neighbours" })).toBeVisible();
    await expect(
      peerSection.getByText("registry domain unavailable · ranked by emission share", {
        exact: true,
      }),
    ).toBeVisible();
  });

  test("keeps failed activity, validator, and emission records scoped and retryable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    let failReads = true;
    const failedRecords = [
      "**/api/v1/subnets/19/event-summary*",
      "**/api/v1/subnets/19/validators*",
      "**/api/v1/subnets/19/emission-recipients*",
    ];
    for (const pattern of failedRecords) {
      await page.route(pattern, async (route) => {
        if (!failReads) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "fixture_failure", message: "Subnet record fixture failed" },
          }),
        });
      });
    }

    await gotoThroughRestart(page, "/subnets/19");

    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    await page
      .locator("#activity")
      .evaluate((element) => element.scrollIntoView({ block: "center" }));

    const activityError = page.locator("#activity").getByRole("alert");
    const validatorsError = page.locator("#validators").getByRole("alert");
    const emissionError = page.locator("#emission-split").getByRole("alert");
    await expect(activityError).toContainText("Couldn't load 30-day subnet event activity");
    await expect(validatorsError).toContainText("Couldn't load subnet validator records");
    await expect(emissionError).toContainText("Couldn't load 7d emission recipients");
    await expect(page.getByText(/temporarily unavailable · (chain-direct|registry)/)).toHaveCount(
      0,
    );

    failReads = false;
    await activityError.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(activityError).toHaveCount(0);
    await expect(
      page.getByRole("group", { name: "Subnet 19 events by kind, 30 days" }),
    ).toBeVisible();

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  });

  test("keeps independent surface and momentum failures distinguishable", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });

    let failReads = true;
    const failedRecords = [
      "**/api/v1/subnets/19/surfaces*",
      "**/api/v1/subnets/19/uptime*",
      "**/api/v1/subnets/19/ohlc*",
      "**/api/v1/subnets/19/history*",
    ];
    for (const pattern of failedRecords) {
      await page.route(pattern, async (route) => {
        if (!failReads) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            ok: false,
            error: { code: "fixture_failure", message: "Subnet record fixture failed" },
          }),
        });
      });
    }

    await gotoThroughRestart(page, "/subnets/19");

    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    await page
      .locator("#surfaces")
      .evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(page.locator("#surfaces").getByRole("alert")).toBeVisible();

    const surfaceError = page.locator("#surfaces").getByRole("alert");
    const priceError = page.locator("#momentum").getByRole("alert").first();
    const historyError = page.locator("#momentum").getByRole("alert").last();
    await expect(surfaceError).toContainText("Couldn't load published subnet surfaces");
    await expect(priceError).toContainText("Couldn't load 30d alpha price history");
    await expect(historyError).toContainText("Couldn't load 30d subnet stake and emission history");

    failReads = false;
    await surfaceError.getByRole("button", { name: "Retry", exact: true }).click();
    // The uptime read failed on its own and keeps its own retry.
    await expect(
      surfaceError.filter({ hasText: "Couldn't load published subnet surfaces" }),
    ).toHaveCount(0);

    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  });

  test("states participation once beside the registration costs and retries it alone", async ({
    page,
  }) => {
    let fail = true;
    await page.route("**/api/v1/subnets/19/cost-to-participate*", async (route) => {
      if (!fail) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "fixture_failure", message: "Subnet record fixture failed" },
        }),
      });
    });
    await gotoThroughRestart(page, "/subnets/19/registrations");
    await page.waitForFunction(() => window.__MG_HYDRATED__ === true);
    const section = page.locator("#participation");
    await section.scrollIntoViewIfNeeded();
    const error = section.getByRole("alert");
    await expect(error).toContainText("Couldn't load subnet participation floors");

    fail = false;
    await error.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(error).toHaveCount(0);
    await expect(section.locator(".mg-fact dt")).toHaveText([
      /Permit floor/,
      /Earning floor/,
      /Slots/,
      /Miners earning nothing/,
    ]);
  });
});
