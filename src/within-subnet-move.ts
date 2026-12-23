/**
 * Stake that changes hotkey or coldkey inside one subnet, told from a trade
 * over the chain core's raw stake events.
 *
 * The chain writes such a move as a StakeRemoved and, at the very next event
 * index, a StakeAdded of the same extrinsic, subnet, alpha and TAO. Nothing is
 * swapped and no swap fee is charged, so it is no volume of the subnet and no
 * capital entering or leaving it. A move between subnets swaps through both
 * pools and names two subnets, so it stays. For one account the two halves
 * can be a real gain and loss, so account flows count them.
 *
 * This is the rule of WITHIN_SUBNET_MOVE_SQL (src/alpha-volume.ts) in event
 * order: the neighbour is the row beside it in the primary key's own order, so
 * a long window needs no sort by amount.
 */
const SAME = [
  "block_number",
  "extrinsic_index",
  "netuid",
  "alpha_rao",
  "amount_rao",
] as const;

const beside = (read: "LAG" | "LEAD", step: "- 1" | "+ 1") =>
  SAME.map(
    (column) =>
      `${read}(t.${column}) OVER stake IS NOT DISTINCT FROM t.${column}`,
  ).join(" AND ") +
  ` AND ${read}(t.event_index) OVER stake = t.event_index ${step} ` +
  `AND ${read}(t.added) OVER stake <> t.added`;

/**
 * `source` without its within-subnet moves, as a derived table to alias.
 * `source` selects block_number, event_index, extrinsic_index, netuid,
 * alpha_rao, amount_rao and `added` (whether the row is a StakeAdded), and
 * only the two stake kinds.
 */
export const withoutWithinSubnetMoves = (source: string): string =>
  "(SELECT m.* FROM (SELECT t.*, t.netuid IS NOT NULL AND t.alpha_rao IS NOT NULL " +
  `AND CASE WHEN t.added THEN ${beside("LAG", "- 1")} ELSE ${beside("LEAD", "+ 1")} END AS moved ` +
  `FROM (${source}) t WINDOW stake AS (ORDER BY t.block_number, t.event_index)) m ` +
  "WHERE m.moved IS NOT TRUE)";
