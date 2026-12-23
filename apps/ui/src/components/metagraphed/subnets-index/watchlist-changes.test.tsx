import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarizeTriggerFilter } from "@/components/metagraphed/alerts-manager";
import { parseSubnetIds } from "@/components/metagraphed/subnet-change-alert-form";
import { ApiSourceProvider } from "@/lib/metagraphed/api-source-context";
import { watchlistChangesQuery } from "@/lib/metagraphed/queries/watchlist-changes";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { WatchlistChanges } from "./watchlist-changes";

const starred = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock("@/lib/metagraphed/watchlist", async (original) => ({
  ...(await original<typeof import("@/lib/metagraphed/watchlist")>()),
  useWatchlist: () => starred,
}));

type Answer = ApiSchema<"WatchlistChangesArtifact">;
const answer: Answer = {
  schema_version: 1,
  netuids: [7],
  since: "2026-12-21T00:00:00.000Z",
  until: "2026-12-22T00:00:00.000Z",
  thresholds: { min_flow_tao: 100, min_move_tao: 100, min_change_pct: 10 },
  sources: [
    { source: "registry", status: "measured", through: "2026-12-22T00:00:00.000Z", note: null },
    { source: "daily_pools", status: "unavailable", through: null, note: null },
  ],
  total: 1,
  by_kind: [{ kind: "owner_changed", count: 1 }],
  entries: [
    {
      id: "7-owner_changed-900-700",
      netuid: 7,
      registered_at_block: 700,
      kind: "owner_changed",
      block: 900,
      at: "2026-12-21T12:00:00.000Z",
      evidence: "first_observed",
      first_observed_block: 900,
      from_block: null,
      from_at: null,
      account: null,
      counterparty: null,
      amount_tao: null,
      change_pct: null,
      changes: [{ field: "owner_coldkey", before: "5Before", after: null }],
      source_url: "https://metagraph.sh/blocks/900",
    },
  ],
  limit: 20,
  next_cursor: "900.7.0",
};

async function render(data: Answer = answer) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true, data }));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  try {
    if (starred.ids.size)
      await client.fetchQuery(watchlistChangesQuery({ netuids: [7], days: 1, page: null }));
    const root = createRootRoute({ component: WatchlistChanges });
    const router = createRouter({ routeTree: root, history: createMemoryHistory() });
    await router.load();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ApiSourceProvider>
          <RouterProvider router={router} />
        </ApiSourceProvider>
      </QueryClientProvider>,
    );
    return { html, fetch };
  } finally {
    client.clear();
  }
}

afterEach(() => {
  starred.ids = new Set();
  vi.unstubAllGlobals();
});

describe("watchlist changes", () => {
  it("lists each change with its evidence and the sources not read", async () => {
    starred.ids = new Set(["7"]);
    const { html, fetch } = await render();
    for (const text of [
      "1 change on 1 watched subnet",
      "Owner changed",
      "First observed here",
      "5Before → Removed",
      "Not read: liquidity and emission",
      "Older watchlist changes",
    ])
      expect(html).toContain(text);
    const asked = new URL(String(fetch.mock.calls[0]![0]), "https://api.metagraph.sh");
    expect(asked.searchParams.get("netuids")).toBe("7");
    const [since, until] = ["since", "until"].map((name) =>
      Date.parse(asked.searchParams.get(name)!),
    );
    expect(until! - since!).toBe(86_400_000);
  });

  it("never calls an unread watchlist unchanged", async () => {
    starred.ids = new Set(["7"]);
    const { html } = await render({ ...answer, total: null, entries: [], next_cursor: null });
    expect(html).toContain("Watchlist changes are unavailable.");
  });

  it("asks for nothing while nothing is starred", async () => {
    const { html, fetch } = await render();
    expect(html).toContain("Star a subnet");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("a subnet-change alert", () => {
  it("reads subnet ids once each and refuses a list with anything else", () => {
    expect(parseSubnetIds("7, 0 7\n64")).toEqual([7, 0, 64]);
    for (const text of ["", "7,x", "70000", "-1"]) expect(parseSubnetIds(text)).toEqual([]);
  });

  it("names its subnets in the list of alerts", () => {
    const trigger = {
      condition: { metric: "subnet_change", netuids: [7, 64] },
    } as unknown as Parameters<typeof summarizeTriggerFilter>[0];
    expect(summarizeTriggerFilter(trigger)).toContain("changes on SN7, SN64");
  });
});
