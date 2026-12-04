// The owner-links serving builder -- shared by the REST handler and the MCP
// tool, so the two surfaces cannot drift. Pure and exported for tests; the
// loader resolves the store (the native seam in owner-links-store.ts) and
// hands its read in.
//
// WHAT A ROW SAYS. Each listed account carries the attribution method's
// `affiliated` verdict (apps/ui/content/docs/attribution-method.mdx) only
// because an on-chain event links it to the owner account, and every link is
// cited to that event's explorer page: a key swap as `key-rotation`, a
// transfer of TAO or of stake from the owner account as `funding-path`. An
// account the route
// does not list is not cleared by it -- `cannot_see` names what the reads do
// not reach, and every unlisted account stays `unresolved`.
//
// THE DECLINE IS NULL, NEVER ZERO. Before the producer has observed the
// families a read rests on, an account count of 0 would claim a measured
// owner with no links, so it reads null with an empty list instead.
import { SITE_ORIGIN } from "./contracts.ts";
import {
  OWNER_LINK_ACCOUNT_CAP,
  OWNER_LINK_STAKE_TRANSFER_CAP,
  OWNER_LINK_TRANSFER_SPAN_CAP,
  selectedOwnerLinksStore,
  type OwnerLinkEvent,
  type OwnerLinksRead,
} from "./owner-links-store.ts";

type Row = Record<string, unknown>;

function toIso(ms: number | null): string | null {
  if (ms == null || !(ms > 0)) return null;
  return new Date(ms).toISOString();
}

/** The explorer page of the event a link rests on, or of its block when the
 * event could not be found in it. */
export function ownerLinkSourceUrl(event: OwnerLinkEvent): string {
  return event.event_index === null
    ? `${SITE_ORIGIN}/blocks/${event.block_number}`
    : `${SITE_ORIGIN}/events/${event.block_number}/${event.event_index}`;
}

/** What the reads behind this route do not reach. Stated in every response,
 * the decline included, so an absent account is never read as cleared. */
export const OWNER_LINKS_CANNOT_SEE: readonly string[] = [
  "Links beyond one step: an account funded by a linked account, and not by the owner account itself, is not read.",
  "Proxy and multisig relations between keys are not read by this route.",
  `Transfers before coverage.transfers_from, and, when transfers_capped is true, those older than the owner account's newest ${OWNER_LINK_TRANSFER_SPAN_CAP} transfer spans.`,
  `Stake transfers while coverage.stake_transfers_derived is false, and, when stake_transfers_capped is true, those older than the owner account's newest ${OWNER_LINK_STAKE_TRANSFER_CAP}.`,
  "A transfer of TAO or stake to an account holding neither a UID nor stake on this subnet: a payment alone says nothing about the subnet.",
  "Stake the owner account moved other than by a stake transfer: an unstake followed by a payment is a transfer of TAO, read only as one.",
  "Relationships made off chain (a shared operator, a custodian, an exchange withdrawal) leave no event here. An account this route does not list is unresolved, which is not a finding.",
  "A child key receives stake the owner delegated to it; that says nothing about who operates the child.",
];

export function buildSubnetOwnerLinks(
  read: OwnerLinksRead | null,
  netuid: unknown,
): Row {
  const captured = read ? toIso(read.captured_ms) : null;
  return {
    schema_version: 1,
    netuid,
    observed_block: read?.block_number ?? null,
    captured_at: captured,
    owner_coldkey: read?.owner_coldkey ?? null,
    owner_hotkey: read?.owner_hotkey ?? null,
    owner_hotkeys: read?.owner_hotkeys ?? [],
    account_count: read ? read.accounts.length : null,
    accounts: (read?.accounts ?? [])
      .slice(0, OWNER_LINK_ACCOUNT_CAP)
      .map((account) => ({
        coldkey: account.coldkey,
        verdict: "affiliated",
        evidence: account.links.map((event) => ({
          kind:
            event.relation === "funded-by-owner" ||
            event.relation === "stake-from-owner"
              ? "funding-path"
              : "key-rotation",
          source_url: ownerLinkSourceUrl(event),
          // The event's own time when its block is held; else the time the
          // owner was read, which the link is at least as old as.
          observed_at: toIso(event.produced_ms) ?? captured ?? "",
        })),
        hotkeys: account.hotkeys,
        holds_uid: account.holds_uid,
        holds_stake: account.holds_stake,
        links: account.links.map((event) => ({
          relation: event.relation,
          method: event.method,
          block_number: event.block_number,
          event_index: event.event_index,
          last_block: event.last_block,
          transfers: event.transfers,
          amount_rao: event.amount_rao,
        })),
      })),
    owner_child_keys: read ? read.child_keys : null,
    coverage: read?.coverage ?? null,
    transfers_capped: read?.transfers_capped ?? null,
    stake_transfers_capped: read?.stake_transfers_capped ?? null,
    cannot_see: [...OWNER_LINKS_CANNOT_SEE],
  };
}

/**
 * A store read, or null.
 *
 * Null for "no store bound" AND for a read that failed -- both render as the
 * same schema-stable decline, because a caller cannot act differently on the
 * two and an error body would turn a degraded tier into a hard failure the
 * sibling subnet routes never have.
 */
export async function loadSubnetOwnerLinks(
  env: unknown,
  netuid: number,
): Promise<OwnerLinksRead | null> {
  const store = selectedOwnerLinksStore(env);
  if (!store) return null;
  try {
    return await store.links(netuid);
  } catch (error) {
    console.error("owner links store read failed:", error);
    return null;
  }
}
