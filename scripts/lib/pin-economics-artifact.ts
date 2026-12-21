import { blockEmissionForIssuance } from "../../src/block-emission.ts";
import { taoToRao } from "../../src/emission-decomposition.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

// #8744: the committed economics artifact is built with no chain reads, so it
// carries no `chain_state` and /api/v1/chain/emission-pipeline would 503 here
// on provenance grounds alone — leaving the route's real body unvalidated.
// Overlay ONE pinned block onto it, using only fields SubnetEconomicsSchema
// already declares, and choose them so all four pipeline identities actually
// hold: the gate is off (theta unset), no subnet burns, q is the 0.75 the
// third identity requires, every subnet is enabled (so nothing can leak to a
// disabled one), and each subnet's TAO channels are its exact share of the
// issuance-derived block emission. That validates a `verified: true` body
// rather than only its shape.
export const PINNED_BLOCK = 8_740_436;
const PINNED_ISSUANCE_TAO = 9_500_000;
/** SubtensorModule.NetworkImmunityPeriod as read from mainnet (#10285). */
const PINNED_IMMUNITY_PERIOD = 864_000;
/** Every fifth non-root subnet, so the ranking has immune rows to exclude. */
const isImmuneFixtureSubnet = (netuid: number) =>
  netuid !== 0 && netuid % 5 === 0;

export function pinEconomicsArtifact(artifact: Row): Row {
  const rows = (artifact.subnets ?? []) as Row[];
  // netuid 0 is root — stage 0 excludes it, so it holds no share and takes no
  // TAO, exactly as the reconstruction will independently conclude.
  const isEligible = (row: Row) => row.netuid !== 0;
  const totalPrice = rows
    .filter(isEligible)
    .reduce((sum, row) => sum + (row.alpha_price_tao || 0), 0);
  const blockEmission = blockEmissionForIssuance(
    taoToRao(PINNED_ISSUANCE_TAO),
  )!;
  const emissionRao = Number(blockEmission.rao_per_block);
  return {
    ...artifact,
    chain_state: {
      block: PINNED_BLOCK,
      block_hash: `0x${"ab".repeat(32)}`,
      total_issuance_tao: PINNED_ISSUANCE_TAO,
      emission_gate_bar: null,
      emission_bar_quantile: 0.75,
      emission_gate_exponent: null,
      // The real mainnet value (#10285). Chosen rather than invented so the
      // fixture exercises the same arithmetic production does.
      network_immunity_period: PINNED_IMMUNITY_PERIOD,
    },
    subnets: rows.map((row) => {
      const price = isEligible(row) ? row.alpha_price_tao || 0 : 0;
      const share = totalPrice > 0 ? price / totalPrice : 0;
      // Split each subnet's whole intake across the two channels so
      // liquidity_fraction is a real fraction rather than a degenerate 0 or 1.
      // Flooring loses under a rao per subnet, well inside the aggregate
      // identity's ±1000-rao tolerance.
      const taoInRao = Math.floor(emissionRao * share * 0.6);
      const excessRao = Math.floor(emissionRao * share) - taoInRao;
      return {
        ...row,
        moving_price_pinned: price,
        // Runtime 509+ supplies this separately. Keep it aligned with the
        // pinned price rather than leaking the live capture into the fixture.
        emission_effective_price: price,
        registration_allowed_pinned: true,
        miner_burned_fraction: 0,
        emission_enabled: true,
        subtoken_enabled: true,
        first_emission_block: 1,
        tao_in_emission_tao: taoInRao / 1e9,
        excess_tao: excessRao / 1e9,
        alpha_in_emission: 0,
        alpha_out_emission: 1,
        // Deregistration inputs, arranged so the ranking has all three cases
        // to sort rather than one: most subnets prunable, every fifth still
        // immune, and every seventh Stable -- whose comparison price is a flat
        // 1.0 and therefore sorts BELOW every real alpha price (~0.008), the
        // opposite of where a moving_price sort would place it.
        registered_at_block: isImmuneFixtureSubnet(row.netuid as number)
          ? PINNED_BLOCK - 1_000
          : (row.netuid as number) * 1_000,
        subnet_mechanism: (row.netuid as number) % 7 === 3 ? 0 : 1,
      };
    }),
  };
}
