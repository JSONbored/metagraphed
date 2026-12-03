// A WeightsSet's subnet, read from its first argument (migration 0113).
//
// The argument is the chain's NetUidStorageIndex, not a bare netuid: subtensor
// (pallets/subtensor/src/subnets/mechanism.rs) stores mechanism `mecid` of a
// subnet under netuid + mecid * GLOBAL_MAX_SUBNET_COUNT (4096), and the event
// names that index, so a set on a subnet's second mechanism reads 4096 +
// netuid. Its subnet is the index modulo 4096, kept only below 1024: the
// bound the chain core's spans hold a netuid to, past every subnet the chain
// has. chain.weight_set_netuid (0113) is the same decode in SQL, and
// tests/weight-set-netuid.test.ts holds the three readings to one answer.

/** GLOBAL_MAX_SUBNET_COUNT: the stride between one subnet's mechanisms. */
export const NETUID_STORAGE_STRIDE = 4096;
/** No subnet at or past this: the spans' and the projections' bound. */
export const WEIGHT_SET_NETUID_BOUND = 1024;

/** The subnet a WeightsSet's storage index names, or null for none. */
export function weightSetNetuid(index: number | null): number | null {
  if (index === null || !Number.isSafeInteger(index) || index < 0) return null;
  const netuid = index % NETUID_STORAGE_STRIDE;
  return netuid < WEIGHT_SET_NETUID_BOUND ? netuid : null;
}

/** The same decode over a SQL integer expression (a u16 or NULL). */
export function weightSetNetuidSql(index: string): string {
  return (
    `(CASE WHEN (${index}) % ${NETUID_STORAGE_STRIDE} < ${WEIGHT_SET_NETUID_BOUND} ` +
    `THEN (${index}) % ${NETUID_STORAGE_STRIDE} END)`
  );
}
