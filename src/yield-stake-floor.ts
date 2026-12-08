// #13736: the per-neuron emission/stake spread counts only neurons holding at
// least one whole alpha of stake. A neuron holding a few rao and any emission
// has a return near 1e10, and one such neuron set the network mean of 11,031
// neurons to 2.6 million while the median was 0.00043. The aggregates
// (network_yield, subnet_yield and the role yields) stay stake-weighted over
// every staked neuron, and each neuron's own yield is still published.
export const YIELD_STAKE_FLOOR_ALPHA = 1;

/** Whether a neuron's stake (in its subnet's alpha) enters the yield spread. */
export function inYieldSpread(stake: number): boolean {
  return stake >= YIELD_STAKE_FLOOR_ALPHA;
}

export const YIELD_SPREAD_FLOOR_NOTE =
  `Over neurons holding at least ${YIELD_STAKE_FLOOR_ALPHA} alpha of stake: ` +
  "a dust-stake neuron's emission/stake return is unbounded and would set " +
  "the mean and the upper tail alone. The stake-weighted aggregate yields " +
  "count every staked neuron.";
