// The UIDs whose miner incentive the runtime withholds (#13609).
//
// subtensor's `distribute_dividends_and_incentives` (run_coinbase.rs) takes
// `get_owner_hotkeys(netuid, SubnetOwner)` -- every hotkey in the owner
// coldkey's `OwnedHotkeys` that holds a UID on the subnet, plus
// `SubnetOwnerHotkey` when it holds one -- and recycles or burns the incentive
// of every UID in that set instead of paying it. `MinerBurned` records the
// fraction it withheld that tempo.
//
// So the set is the owner's keys, not one hotkey, and it does not depend on
// MinerBurned: a UID is in it whether or not it earned this tempo. Until
// #13609 only the `SubnetOwnerHotkey` UID was flagged, and only where
// MinerBurned > 0, which missed the owner UID on 74 subnets and every other
// owner hotkey on the 15 subnets that hold more than one (8 on SN12) when
// checked against the archive on 2026-12-03.
//
// A hotkey's owning coldkey (`Owner`, the coldkey a metagraph row carries) is
// the coldkey whose `OwnedHotkeys` lists it: the pallet writes both together.
// Matching rows on that coldkey gave exactly the runtime's set on all 132
// subnets at block 9,644,493, read from `OwnedHotkeys` directly.

/** The subnet owner's two keys that decide which of its UIDs burn. */
export interface BurnOwner {
  /** SubtensorModule.SubnetOwnerHotkey. */
  hotkey: string | null;
  /** SubtensorModule.SubnetOwner. */
  coldkey: string | null;
}

/** A BurnOwner from two stored cells, or null when neither is a key. */
export function burnOwner(hotkey: unknown, coldkey: unknown): BurnOwner | null {
  const owner = {
    hotkey: typeof hotkey === "string" && hotkey ? hotkey : null,
    coldkey: typeof coldkey === "string" && coldkey ? coldkey : null,
  };
  return owner.hotkey === null && owner.coldkey === null ? null : owner;
}

/** Whether the runtime withholds this row's incentive: its hotkey is the
 * owner hotkey, or the owner coldkey owns it. False without an owner. The
 * runtime withholds only incentive: an owner's validator UID keeps its
 * dividends (10 of the 32 extra owner UIDs on 2026-12-03 were validators with
 * incentive 0 and dividends up to 0.68), so what of its emission is burned is
 * its miner pay alone (src/uid-pay.ts). */
export function isBurnUid(
  row: { hotkey?: unknown; coldkey?: unknown } | null | undefined,
  owner: BurnOwner | null | undefined,
): boolean {
  if (!owner || !row) return false;
  return (
    (owner.hotkey !== null && row.hotkey === owner.hotkey) ||
    (owner.coldkey !== null && row.coldkey === owner.coldkey)
  );
}
