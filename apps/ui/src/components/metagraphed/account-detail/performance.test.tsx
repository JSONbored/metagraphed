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
import type { ApiSchema } from "@/lib/metagraphed/types";
import { AccountPerformance } from "./performance";

const ss58 = "5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9";
const hotkey = "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u";
type Answer = ApiSchema<"AccountPerformanceArtifact">;

const point = (block: number, at: string, value_tao: number | null): Answer["points"][number] => ({
  block,
  at,
  value_tao,
  tao_usd: null,
  value_usd: null,
  balance_tao: value_tao,
  root_tao: value_tao === null ? null : 0,
  alpha_tao: value_tao === null ? null : 0,
  subnet_count: value_tao === null ? null : 0,
  largest_netuid: null,
  largest_share: value_tao === null ? null : 0,
  hhi: null,
  unavailable: value_tao === null ? "price_missing" : null,
});
const begin = point(100, "2026-12-03T00:00:00.000Z", 100);
const end = point(300, "2026-12-05T00:00:00.000Z", 111.5);
const measured: Answer = {
  schema_version: 1,
  ss58,
  window: "30d",
  status: "measured",
  reason: null,
  coverage: {
    requested_from: "2026-11-23T00:00:00.000Z",
    from_block: 100,
    from: begin.at,
    to_block: 300,
    to: end.at,
    truncated: true,
    stake_history_from_block: 90,
    events_through_block: 300,
    oldest_pool_block: null,
    event_count: 3,
  },
  begin,
  end,
  reconciliation: {
    begin_tao: 100,
    deposits_tao: 7,
    withdrawals_tao: 0,
    stake_received_tao: 0,
    stake_sent_tao: 0,
    pool_growth_tao: 3,
    root_claims_tao: 0,
    own_hotkey_tao: 0,
    auto_staked_tao: 0,
    market_tao: 1,
    swap_fees_tao: 0,
    transaction_fees_tao: 0,
    other_credits_tao: 0,
    protocol_payments_tao: 0,
    removed_subnets_tao: 0,
    residual_tao: 0.5,
    end_tao: 111.5,
    residual_share: 0.5 / 111.5,
  },
  benchmark: {
    held_tao: 107,
    difference_tao: 4.5,
    held_usd: null,
    difference_usd: null,
    time_weighted_return: 0.04,
  },
  gains: {
    lot_method: "fifo_purchased_first",
    realized_tao: null,
    unrealized_tao: null,
    subnets: [
      {
        netuid: 7,
        realized_tao: null,
        unrealized_tao: null,
        cost_tao: null,
        purchased_alpha: null,
        unpurchased_alpha: null,
        unavailable: "received_stake_basis_unknown",
      },
    ],
  },
  exit_estimate: {
    value_tao: null,
    value_usd: null,
    price_impact_tao: null,
    pools_observed_at: null,
    basis: "constant_product_pool",
  },
  delegated_by_others: { hotkey_count: 1, delegated_tao: 900, captured_at: null },
  points: [begin, point(200, "2026-12-04T00:00:00.000Z", null), end],
  position_count: 0,
  positions: [],
  transaction_count: 1500,
  transactions: [
    {
      block: 250,
      event_index: 4,
      extrinsic_index: 1,
      at: end.at,
      kind: "stake_received",
      netuid: 7,
      hotkey,
      counterparty: null,
      tao: 1,
      alpha: 2,
      source_url: "https://metagraph.sh/events/250/4",
    },
  ],
  reward_count: 1,
  rewards: [
    {
      from_block: 200,
      to_block: 300,
      to: end.at,
      kind: "pool_growth",
      netuid: 7,
      hotkey,
      alpha: 6,
      tao: 3,
    },
  ],
};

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
