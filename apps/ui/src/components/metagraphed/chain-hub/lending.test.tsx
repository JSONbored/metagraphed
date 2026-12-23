import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { normalizeEmissionPipeline } from "@/lib/metagraphed/queries";
import type { ChainLending } from "@/lib/metagraphed/types";
import { ChainLendingEvidence } from "./lending";

const terms = {
  min_notional_rao: "9007199254740993",
  short_cover_bps: 40000,
  max_short_share_bps: 100,
  max_short_duration_blocks: 50400,
  long_dump_cover_bps: 10000,
  max_long_share_bps: 250,
  max_long_duration_blocks: 4294967295,
  long_apr_bps: 1250,
  long_rate_cap_bps: 20000,
  short_apr_bps: 0,
  short_rate_cap_bps: 15000,
  charge_interval_blocks: 1800,
  deprecated_yield_margin_bps: 9999,
};

const settings: ChainLending = {
  shorting_enabled: true,
  longing_enabled: false,
  buy_longing_enabled: false,
  short_funding: "lift",
  total_positions: 0,
  short_yield_multiplier: 2,
  long_yield_multiplier: 2,
  terms,
};

async function render(
  lending: unknown,
  pending = false,
  hash = "0x" + "a".repeat(64),
  block = 9_730_627,
  specVersion?: unknown,
  flowParams?: unknown,
) {
  const { chain_state } = normalizeEmissionPipeline({
    chain_state: {
      block,
      block_hash: hash,
      lending,
      spec_version: specVersion,
      flow_params: flowParams,
    },
  });
  const root = createRootRoute({
    component: () => <ChainLendingEvidence pending={pending} state={chain_state} />,
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory() });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("network lending settings", () => {
  it("preserves exact amounts, zeroes, both APR settings and the source block", async () => {
    const html = await render(settings);
    expect(html).toContain('id="lending"');
    expect(html).toContain('href="/blocks/9730627"');
    expect(html).toContain("Open positions");
    expect(html).toContain(">0<");
    expect(html).toContain("Enabled");
    expect(html).toContain("Disabled");
    expect(html).toContain("pool reserves");
    expect(html).toContain("9007199.254740993 TAO");
    expect(html).toContain("4,294,967,295 blocks");
    expect(html).toContain("<summary");
    for (const rate of ["0.00%", "12.50%", "1.00%", "2.50%", "150.00%", "200.00%"]) {
      expect(html).toContain(rate);
    }
    expect(html).not.toContain("99.99%");
  });

  it("uses the captured runtime and falls back to the activation block for legacy captures", async () => {
    expect(await render(settings, false, undefined, 9_737_439, 508)).toContain(
      "measured staker yield",
    );
    expect(await render(settings, false, undefined, 9_737_440, 507)).not.toContain(
      "measured staker yield",
    );
    expect(await render(settings, false, undefined, 9_737_440, 0)).toContain(
      "measured staker yield",
    );
  });

  it.each([9_737_439, 9_737_440, 9_750_433, 9_751_811])(
    "uses the lending rules at finalized block %i",
    async (block) => {
      const html = await render(
        { ...settings, terms: { ...terms, short_apr_bps: 1800 } },
        false,
        undefined,
        block,
      );
      expect(html).toContain("12.50%");
      if (block === 9_737_439) {
        expect(html).toContain("18.00%");
        expect(html.match(/APR floor/g)).toHaveLength(2);
        expect(html).not.toContain("measured staker yield");
      } else {
        expect(html).not.toContain("18.00%");
        expect(html.match(/APR floor/g)).toHaveLength(1);
        expect(html).toContain("measured staker yield");
        expect(html).toContain("2 × the root proportion");
        expect(html).toContain("utilization");
      }
    },
  );

  it("states the interest an early close still pays, only when the chain reported a period", async () => {
    const at = (flow?: unknown) => render(settings, false, undefined, 9_782_772, 602, flow);
    expect(await at({ short_min_hold: "50400" })).toContain("closed within 50,400 blocks");
    for (const flow of [undefined, null, {}, { short_min_hold: "0" }, { short_min_hold: 50400.5 }])
      expect(await at(flow)).not.toContain("closed within");
  });

  it("preserves settings if terms are absent, malformed or outside the contract", async () => {
    for (const sample of [
      undefined,
      { ...terms, min_notional_rao: "18446744073709551616" },
      { ...terms, short_apr_bps: -1 },
      { ...terms, long_rate_cap_bps: "100" },
    ]) {
      const html = await render({ ...settings, short_funding: "mint", terms: sample });
      expect(html).toContain("newly minted alpha");
      expect(html).toContain("Rates and limits were unavailable");
      expect(html).not.toContain("APR floor");
    }
  });

  it("never converts missing or malformed evidence to a disabled market", async () => {
    expect(await render(null, true)).toContain("Loading lending settings");
    expect(await render(settings, false, "bad")).toContain("unavailable");
    for (const raw of [
      null,
      { ...settings, shorting_enabled: 0 },
      { ...settings, short_funding: "unknown" },
      { ...settings, total_positions: 4294967296 },
    ]) {
      const html = await render(raw);
      expect(html).toContain("Finalized lending settings are unavailable");
      expect(html).not.toContain("Disabled");
    }
  });
});
