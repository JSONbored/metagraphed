import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { normalizeEmissionPipeline } from "@/lib/metagraphed/queries";
import { PoolTaxEvidence, PoolTaxReport } from "./pool-tax";

async function render(element: ReactElement) {
  const root = createRootRoute({ component: () => element });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}
const evidence = (bps: unknown, netuid?: number, hash = "0x" + "a".repeat(64)) => {
  const { chain_state } = normalizeEmissionPipeline({
    chain_state: { block: 9767059, block_hash: hash, pool_liquidity_tax_bps: bps },
  });
  return render(<PoolTaxEvidence state={chain_state} netuid={netuid} pending={false} />);
};
const report = (args: unknown) =>
  render(
    <PoolTaxReport
      event={{
        block_number: 9767013,
        event_index: 194,
        pallet: "SubtensorModule",
        method: "PoolLiquidityTaxed",
        args,
      }}
    />,
  );
describe("pool liquidity tax", () => {
  it("links a measured annual rate to the source block and filtered reports", async () => {
    const html = await evidence(1800, 18);
    for (const label of [
      "18.00%",
      "/blocks/9767059",
      "PoolLiquidityTaxBpsSet",
      "PoolLiquidityTaxed",
      "pool_tax_netuid=18",
    ])
      expect(html).toContain(label);
    expect(await evidence(1)).toContain("0.01%");
    expect(await evidence(5000)).toContain("50.00%");
    expect(await evidence(0)).toContain("off (0%)");
    expect(await evidence(1800, 0)).not.toContain("pool liquidity tax");
  });
  it("keeps unavailable values distinct from disabled", async () => {
    for (const bps of [undefined, null, -1, 5001, 0.5, "0", NaN])
      expect(await evidence(bps)).toContain("unavailable");
    expect(await evidence(0, 18, "")).toContain("unavailable");
  });
  it("distinguishes legacy, cumulative and malformed reports", async () => {
    expect(await report({ netuid: [18] })).toContain("Reported for this block");
    const html = await report({ netuid: 18, start_block: 9765213, end_block: 9767013 });
    for (const label of [
      "/blocks/9765213",
      "/blocks/9767013",
      "inclusive",
      "/subnets/18",
      "pool_tax_netuid=18",
    ])
      expect(html).toContain(label);
    expect(await report({ netuid: 18, start_block: 10, end_block: 9 })).toContain(
      "interval unavailable",
    );
    expect(await report({ netuid: [18, 19] })).not.toContain("SN18");
  });
});
