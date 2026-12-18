// The account-autostake store contract -- the native seam
// /accounts/{ss58}/autostake reads through. Same shape discipline as
// selectedAccountLocksStore: a key ABSENT from the env means "no store", which
// the builder renders as the schema-stable decline; a key present with the
// wrong shape is a configuration error worth throwing on.
//
// Two SubtensorModule maps, both read whole by the producer's storage-state
// pass into state.storage_values (migration 0077):
//   AutoStakeDestination          (coldkey, netuid) -> hotkey: where the
//                                 coldkey's mining incentive on a subnet is
//                                 staked as it is paid
//   AutoStakeDestinationColdkeys  (hotkey, netuid) -> Vec<coldkey>: every
//                                 coldkey autostaking to the hotkey there
// So one account reads both ways: the destinations it set as a coldkey, and
// the coldkeys that autostake into it as a hotkey.

import type { z } from "zod";
import type { AutostakeDestinationSchema } from "../schemas-src/routes/account-autostake.ts";

type AutostakeDestination = z.infer<typeof AutostakeDestinationSchema>;

/** The coldkeys autostaking to the account, as a hotkey, on one subnet. */
export interface AutostakeIncomingRow {
  netuid: number;
  /** Every coldkey the chain lists, SS58, at most AUTOSTAKE_COLDKEY_CAP. */
  coldkeys: string[];
  /** The list's full length. */
  coldkey_count: number;
}

export interface AutostakeRead {
  /** The block the producer last read both maps whole at (the older one). */
  block_number: number;
  /** One per subnet where the account set a destination as a coldkey: the
   * published `AutostakeDestination`, so a row cannot drift from the schema. */
  destinations: AutostakeDestination[];
  incoming: AutostakeIncomingRow[];
}

/** The most coldkeys one subnet's incoming list returns; `coldkey_count`
 * counts every one. */
export const AUTOSTAKE_COLDKEY_CAP = 1000;

export interface AutostakeStore {
  /** The account's autostake state, or null before the producer has read
   * both maps. */
  read(account: string): Promise<AutostakeRead | null>;
}

export function selectedAutostakeStore(env: unknown): AutostakeStore | null {
  if (!env || typeof env !== "object" || !("AUTOSTAKE_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).AUTOSTAKE_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).read !== "function"
  )
    throw new TypeError("Invalid native autostake store");
  return store as AutostakeStore;
}
