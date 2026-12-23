// Which registration of a netuid a stored epoch belongs to.
//
// state.hotkey_alpha_epochs is keyed by netuid and block, and a netuid is
// reused: its rows run from one subnet straight into the next, and a subnet
// that was dissolved keeps its last row for ever. state.subnets holds each
// registration's block and, once it ended, the first block it was seen gone
// at. Every reader that treats a netuid as one subnet bounds itself through
// these.

interface Reader {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

export interface Registration {
  registered_at_block: number;
  /** The first block the subnet was seen gone at. Null while it is active. */
  ended_at_block: number | null;
}

const REGISTRATIONS_SQL =
  "SELECT r.registered_at_block::integer AS registered_at_block, " +
  "CASE WHEN bool_or(r.valid_to IS NULL) THEN NULL ELSE max(r.valid_to) END::integer AS ended_at_block " +
  "FROM subnets r WHERE r.netuid = ? GROUP BY r.registered_at_block " +
  "ORDER BY r.registered_at_block DESC";

/** Every registration of a netuid, the newest first: a handful of rows by the
 * primary key's prefix. Empty while the subnet history holds none for it. */
export const readRegistrations = (state: Reader, netuid: number) =>
  state.query<Registration>(REGISTRATIONS_SQL, [netuid]);

/** (netuid): the first block of a netuid's newest registration, for a read
 * that serves the netuid as it is now: a subnet registered again never answers
 * with the old one's epochs. 0 when none is recorded, which bounds nothing.
 * It is bound, not correlated, so it is one value the epoch index seeks to and
 * the old subnet's rows are never walked. */
export const NEWEST_REGISTRATION =
  "COALESCE((SELECT max(r.registered_at_block) FROM subnets r WHERE r.netuid = ?), 0)";

/** Whether an epoch row `e` (netuid, block_number) is the active subnet's.
 * Root is never dissolved. A row the subnets pass has not reached yet is
 * newer than what that pass can say, so only its registration is checked. */
export const activeEpoch = (e: string) =>
  `(${e}.netuid = 0 OR EXISTS (SELECT 1 FROM subnets r WHERE r.netuid = ${e}.netuid ` +
  `AND r.valid_to IS NULL AND r.registered_at_block <= ${e}.block_number) ` +
  "OR NOT EXISTS (SELECT 1 FROM observations o WHERE o.family = 'subnets' " +
  `AND o.block_number >= ${e}.block_number))`;

/** The first block of the registration a netuid had at a block, both named as
 * SQL. 0 when none is recorded, which bounds nothing. */
export const registrationFloor = (netuid: string, block: string) =>
  `COALESCE((SELECT max(r.registered_at_block) FROM subnets r WHERE r.netuid = ${netuid} ` +
  `AND r.registered_at_block <= ${block}), 0)`;
