import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { normalizeSubnetBurnHistory, subnetBurnHistoryQuery } from "@/lib/metagraphed/queries";
import type { SubnetSettings } from "@/lib/metagraphed/types";
import { PriceRecords, settingRules } from "./-subnets-registrations-page";

vi.mock("./subnets.$netuid_.registrations", () => ({
  Route: {
    useParams: () => ({ netuid: 74 }),
    useSearch: () => ({ before: "2026-09-01T00:00:00.000Z" }),
    useNavigate: () => vi.fn(),
  },
}));

async function render(series: "metagraph" | "timed", response: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  const page = subnetBurnHistoryQuery(74, "all", {
    series,
    before: "2026-09-01T00:00:00.000Z",
    limit: 25,
  });
  const root = createRootRoute({ component: () => <PriceRecords series={series} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  try {
    await router.load();
    if (response !== undefined) {
      client.setQueryData([...page.queryKey], { data: normalizeSubnetBurnHistory(74, response) });
    }
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

const sample = { observed_at: "2026-08-29T23:59:59.117Z", burn_tao: 0 };

describe("Rules from the stored settings", () => {
  const settings = {
    owner_immune_uid_limit: 1,
    min_non_immune_uids: 10,
    collateral_lock_share_ratio: 0,
  } as SubnetSettings;
  const shown = (value: SubnetSettings | null) =>
    settingRules(value).map((row) => [row.key, row.value]);

  it("shows each rule, and no collateral as none rather than zero", () => {
    expect(shown(settings)).toEqual([
      ["owner_immune_uid_limit", "1"],
      ["min_non_immune_uids", "10"],
      ["collateral_lock_share_ratio", "none"],
    ]);
    expect(shown({ ...settings, collateral_lock_share_ratio: 0.5 })[2]![1]).toBe("50.0%");
    expect(shown({ ...settings, collateral_lock_share_ratio: null })[2]![1]).toBe("—");
  });

  it("adds no row when the settings could not be read", () => {
    expect(shown(null)).toEqual([]);
  });
});

describe("Registration prices", () => {
  it("shows a measured zero and links each finalized block on a historical page", async () => {
    const html = await render("metagraph", {
      series: "metagraph",
      points: [
        { ...sample, block_number: 8800000, epoch_block: 8799999, registered_at_block: 412 },
      ],
      next_before: sample.observed_at,
    });
    expect(html).toContain("2026-08-29 23:59:59.117");
    expect(html).toContain("0.000000000");
    for (const n of [8800000, 8799999, 412]) expect(html).toContain(`href="/blocks/${n}"`);
    for (const control of ["Go to date", "Latest", "Older prices"]) expect(html).toContain(control);
    expect(html).not.toContain("Start of recorded prices");
  });

  it("ends the timed series without attributing samples to a block", async () => {
    const html = await render("timed", { series: "timed", points: [sample] });
    expect(html).toContain("Start of recorded prices");
    expect(html).toContain("Timed samples have no verified block");
    expect(html).not.toContain("Observed block");
    expect(html).not.toContain("Older prices");
  });

  it("distinguishes loading, empty, missing and mismatched sources", async () => {
    expect(await render("timed", undefined)).toContain("Loading recorded prices");
    const empty = await render("timed", { series: "timed", points: [] });
    expect(empty).toContain("No recorded prices in this range");
    expect(empty).not.toContain("Start of recorded prices");
    for (const series of [null, "metagraph"]) {
      const unavailable = await render("timed", {
        series,
        points: [sample],
        next_before: sample.observed_at,
      });
      expect(unavailable).toContain("Price history is unavailable");
      expect(unavailable).toContain("Retry");
      expect(unavailable).not.toContain("Older prices");
      expect(unavailable).not.toContain("0.000000000");
    }
  });
});
