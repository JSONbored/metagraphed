import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountPerformanceQuery } from "@/lib/metagraphed/queries";
import { measured } from "../../../../tests/e2e/fixtures/account-performance";
import { AccountPerformance } from "./performance";

const { ss58 } = measured;
type Answer = typeof measured;

async function render(data: Answer, degraded = false) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { ok: true, data },
        { headers: degraded ? { "x-metagraph-degraded": "tier_unavailable" } : {} },
      ),
    ),
  );
  const client = new QueryClient();
  try {
    await client.fetchQuery(accountPerformanceQuery(ss58, "30d"));
    const root = createRootRoute({
      component: () => <AccountPerformance ss58={ss58} nameOf={(netuid) => `Subnet ${netuid}`} />,
    });
    const router = createRouter({ routeTree: root, history: createMemoryHistory() });
    await router.load();
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("account performance", () => {
  it("shows every component, the residual and what limits the range", async () => {
    const html = await render(measured);
    for (const text of [
      "Unexplained",
      "TAO received",
      "Staking rewards",
      "Against holding TAO",
      "blocks 100 to 300",
      "starts later than asked",
      "Received stake has no known cost",
      "Price missing",
      "Delegated by others",
      "Newest 1 of 1,500",
      "Stake received",
      "Pool growth",
      "Subnet 7",
    ])
      expect(html).toContain(text);
    // Six TAO figures in one row are too narrow to show in full.
    expect(html).toMatch(/<dl class="mg-facts" data-variant="grid" data-count="6">/);
  });

  it("gives the reason when nothing could be measured", async () => {
    const html = await render(
      {
        ...measured,
        status: "unavailable",
        reason: "too_many_events",
        coverage: null,
        begin: null,
        end: null,
        reconciliation: null,
      },
      true,
    );
    expect(html).toContain("moved too often");
    expect(html).not.toContain("Unexplained");
  });
});
