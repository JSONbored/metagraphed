// The owner-links store contract -- the native seam /subnets/{netuid}/owner-links
// reads through. Same shape discipline as selectedAlphaPoolsStore: a key
// ABSENT from the env means "no store", which the builder renders as the
// schema-stable decline; a key present with the wrong shape is a
// configuration error worth throwing on.
//
// What a read holds is the linkable evidence the attribution method admits
// (apps/ui/content/docs/attribution-method.mdx, section 3), one step deep:
// the owner's own keys, and the accounts ONE step from the owner coldkey
// through an event the chain recorded -- a coldkey swap, or a transfer of TAO
// or of stake from the owner coldkey to an account that holds a UID or stake
// on the subnet. A link never chains, so nothing here is two steps away.

/** One hotkey on the subnet and the UIDs it holds there now. */
export interface OwnerLinkHotkey {
  hotkey: string;
  uids: number[];
}

/** How a linked account relates to the owner coldkey. */
export const OWNER_LINK_RELATIONS = [
  // The owner coldkey swapped to this account (ColdkeySwapped, or
  // AllBalanceUnstakedAndTransferredToNewColdkey).
  "successor",
  // This account swapped to the owner coldkey.
  "predecessor",
  // The owner coldkey sent this account TAO (a Balances transfer), and the
  // account holds a UID or stake on the subnet.
  "funded-by-owner",
  // The owner coldkey moved stake to this account (StakeTransferred, on any
  // subnet), and the account holds a UID or stake on this one.
  "stake-from-owner",
] as const;
type OwnerLinkRelation = (typeof OWNER_LINK_RELATIONS)[number];

/** The key-swap events that link two coldkeys: each names the old key as
 * its account and the new one as its counterparty, and each is a swap the
 * chain carried out. A scheduled or announced swap is not one yet. */
export const OWNER_LINK_SWAP_METHODS = [
  "ColdkeySwapped",
  "AllBalanceUnstakedAndTransferredToNewColdkey",
] as const;

/** One event linking an account to the owner coldkey. */
export interface OwnerLinkEvent {
  relation: OwnerLinkRelation;
  /** The event's name: ColdkeySwapped, Transfer, ... */
  method: string;
  /** The event's block: a path's first transfer read. */
  block_number: number;
  /** Null when the transfer's own event could not be found in its block
   * (a span records the block, not the event). */
  event_index: number | null;
  /** The block's time, epoch ms, or null when the block is not held. */
  produced_ms: number | null;
  /** A path's newest transfer read; null for a key swap. */
  last_block: number | null;
  /** A funding path's rao over every transfer read, decimal text; null for
   * a key swap or a stake path, or when a transfer read carried no amount.
   * A stake path's amounts are not summed: its transfers may be on
   * different subnets. */
  amount_rao: string | null;
  /** How many transfers the path holds; null for a key swap. */
  transfers: number | null;
}

/** One account linked to the owner coldkey, with what it holds on the
 * subnet. */
export interface OwnerLinkedAccount {
  coldkey: string;
  /** Its hotkeys holding a UID on the subnet now. */
  hotkeys: OwnerLinkHotkey[];
  holds_uid: boolean;
  /** Whether it holds stake (a current AlphaV2 share row) on the subnet. */
  holds_stake: boolean;
  /** Its links, newest first. */
  links: OwnerLinkEvent[];
  /** How many accounts the owner coldkey sent TAO or stake to in the 30 days
   * up to its newest transfer to this one, this one included. A path counts
   * when its first and newest transfers span any of those days, so this can
   * overstate the number and never understates it from the transfers read.
   * Null for an account linked by key swaps alone. */
  payees: number | null;
}

/** A child key of an owner hotkey on the subnet: stake the owner delegated
 * to the child, which says nothing about who operates the child. */
export interface OwnerChildKey {
  parent: string;
  child: string;
  /** u64 proportion as decimal text. */
  proportion: string;
  since_block: number;
}

/** The block ranges the link reads are complete over. */
export interface OwnerLinksCoverage {
  relations_from: number | null;
  relations_through: number | null;
  /** False while the relation derivation is still filling or retrying. */
  relations_derived: boolean;
  /** False while relations_derived is, or while the stake transfers held
   * before migration 0120 are still being derived. */
  stake_transfers_derived: boolean;
  /** The lowest block whose transfers the spans hold: the account-event
   * floor, or above it while the span fill is still folding older blocks. */
  transfers_from: number | null;
  transfers_through: number | null;
  /** False while the span fill has older blocks still to fold. */
  transfers_folded: boolean;
}

export interface OwnerLinksRead {
  /** The block and time of the subnets observation the owner was read at. */
  block_number: number;
  captured_ms: number;
  owner_coldkey: string;
  owner_hotkey: string;
  /** Every hotkey the owner holds on the subnet: SubnetOwnerHotkey and each
   * hotkey whose current registration names the owner coldkey. */
  owner_hotkeys: OwnerLinkHotkey[];
  /** Every linked account, the newest link first. */
  accounts: OwnerLinkedAccount[];
  /** Null before the child-keys family is observed. */
  child_keys: OwnerChildKey[] | null;
  coverage: OwnerLinksCoverage;
  /** True when the owner coldkey's outbound transfer spans reached
   * OWNER_LINK_TRANSFER_SPAN_CAP, so older funding paths were not read. */
  transfers_capped: boolean;
  /** True when the owner coldkey's stake transfers reached
   * OWNER_LINK_STAKE_TRANSFER_CAP, so older stake paths were not read. */
  stake_transfers_capped: boolean;
}

/** The most key-swap events one read takes a side, newest first. */
export const OWNER_LINK_RELATION_CAP = 500;
/** The most of the owner coldkey's outbound transfer spans one read takes,
 * newest first. A span is one (1,000-block span, recipient) group. */
export const OWNER_LINK_TRANSFER_SPAN_CAP = 5000;
/** The most of the owner coldkey's stake transfers one read takes, newest
 * first. */
export const OWNER_LINK_STAKE_TRANSFER_CAP = 5000;
/** The most linked accounts one response lists; `account_count` counts every
 * one. */
export const OWNER_LINK_ACCOUNT_CAP = 500;

export interface OwnerLinksStore {
  /** The subnet's owner links, or null before the producer has observed the
   * families a read rests on or when the subnet has no owner row. */
  links(netuid: number): Promise<OwnerLinksRead | null>;
}

export function selectedOwnerLinksStore(env: unknown): OwnerLinksStore | null {
  if (!env || typeof env !== "object" || !("OWNER_LINKS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).OWNER_LINKS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).links !== "function"
  )
    throw new TypeError("Invalid native owner links store");
  return store as OwnerLinksStore;
}
