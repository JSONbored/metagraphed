// What a bare number typed into a search box can mean (#12025).
//
// "19" is block #19 and also SN19. Both search entries -- the header palette
// and the homepage omnibox -- used to offer only the block, so the most
// common reading of a small number (a netuid) needed "sn19" to reach. A
// number in netuid range now offers both destinations, subnet first; a number
// past that range is a block alone. One helper, so the two entries cannot
// drift apart again.

/** The largest number read as a possible netuid, matching the `sn19` form's
 * bound in both search entries. */
export const MAX_NETUID_QUERY = 1024;

export type NumericDestination =
  { kind: "subnet"; netuid: number } | { kind: "block"; ref: string };

/** The destinations a bare decimal query names, in display order; empty for
 * anything that is not a canonical non-negative decimal of at most ten
 * digits. */
export function numericQueryDestinations(query: string): NumericDestination[] {
  if (!/^(?:0|[1-9][0-9]{0,9})$/.test(query)) return [];
  const value = Number(query);
  const block: NumericDestination = { kind: "block", ref: query };
  return value <= MAX_NETUID_QUERY ? [{ kind: "subnet", netuid: value }, block] : [block];
}
