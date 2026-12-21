import assert from "node:assert/strict";
import { test } from "vitest";
import { buildEmissionDecomposition } from "../src/emission-decomposition.ts";
import { pinEconomicsArtifact } from "../scripts/lib/pin-economics-artifact.ts";

test("the API fixture aligns runtime effective prices with its TAO channels (#14365)", () => {
  const pinned = pinEconomicsArtifact({
    subnets: [0, 1, 2].map((netuid) => ({
      netuid,
      alpha_price_tao: netuid,
      emission_effective_price: 999,
    })),
  });

  const effectivePrices = (
    pinned.subnets as { emission_effective_price: number }[]
  ).map((row) => row.emission_effective_price);
  assert.deepEqual(effectivePrices, [0, 1, 2]);
  const result = buildEmissionDecomposition({
    subnets: pinned.subnets,
    chainState: pinned.chain_state,
  });
  assert.equal(
    result.verification.verified,
    true,
    JSON.stringify(result.verification.checks),
  );
  assert.equal(result.subnets[1]?.final_share, 1 / 3);
  assert.equal(result.subnets[2]?.final_share, 2 / 3);
});
