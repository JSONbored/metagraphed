import type { CompareSubnet } from "./types";

/**
 * A subnet's staked alpha at its current alpha price, in TAO: the one stake
 * figure two subnets can be ranked on, since each subnet's alpha is its own
 * token. Null when either side is unpublished, never a zero.
 */
export function stakeValueTao(subnet: CompareSubnet | undefined): number | null {
  const alpha = subnet?.economics?.total_stake_alpha;
  const price = subnet?.economics?.alpha_price_tao;
  return typeof alpha === "number" &&
    Number.isFinite(alpha) &&
    typeof price === "number" &&
    Number.isFinite(price)
    ? alpha * price
    : null;
}
