import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import type { SubnetLending } from "@/lib/metagraphed/lending-queries";
import { LendingRatesEvidence, shareUsed } from "./lending-rates";

// Finney block 9782772, SN5.
const data: SubnetLending = {
  schema_version: 1,
  netuid: 5,
  block_number: 9782772,
  block_hash: "0x" + "a".repeat(64),
  queried_at: "2026-12-23T03:48:36Z",
  market: {
    dissolving: false,
    pool_tao_rao: "32659138388270",
    pool_alpha_rao: "1",
    shorts: {
      enabled: true,
      staker_yield_bps: 3650,
      base_rate_bps: 3650,
      rate_bps: 4184,
      rate_cap_bps: 20000,
      open_interest_rao: "213625932067",
      open_interest_limit_rao: "6529836137404",
      room_rao: "2602922022365",
    },
    longs: {
      enabled: false,
      buy_longs_enabled: true,
      apr_floor_bps: 1800,
      staker_yield_bps: 2749,
      rate_bps: 1800,
      rate_cap_bps: 1800,
      lifted_tao_rao: "0",
      room_rao: "2969012580751",
    },
  },
};

async function render(sample?: SubnetLending) {
  const root = createRootRoute({ component: () => <LendingRatesEvidence data={sample} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("subnet borrowing rates", () => {
  it("keeps the floor, the subnet rate and the cap apart", async () => {
    const html = await render(data);
    for (const text of [
      "41.84%",
      "36.50%",
      "200.00%",
      "3.3%",
      "18.00%",
      "27.49%",
      'href="/blocks/9782772"',
      "New longs are off.",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("dissolved");
  });

  it("shows an unknown share as unknown and names every closed side", async () => {
    const market = data.market!;
    const html = await render({
      ...data,
      market: {
        ...market,
        dissolving: true,
        shorts: {
          ...market.shorts,
          enabled: false,
          open_interest_rao: null,
          open_interest_limit_rao: null,
        },
        longs: { ...market.longs, buy_longs_enabled: false },
      },
    });
    expect(html).toContain("New shorts and longs and buy longs are off.");
    expect(html).toContain("being dissolved");
    expect(html).toContain("—");
  });

  it("declines a failed read and a subnet that does not exist", async () => {
    for (const sample of [
      undefined,
      { ...data, block_number: null, market: null },
      { ...data, market: null },
    ])
      expect(await render(sample)).toContain("Borrowing rates unavailable");
  });

  it("measures the share exactly and never divides by an empty limit", () => {
    expect(shareUsed("0", "10")).toBe(0);
    expect(shareUsed("10", "10")).toBe(1);
    expect(shareUsed("9007199254740993", "18014398509481986")).toBe(0.5);
    expect(shareUsed("1", "0")).toBeNull();
    expect(shareUsed(null, "1")).toBeNull();
  });
});
