// The event kinds the account and subnet event feeds cannot answer for.
//
// Those feeds read chain.account_events, which holds an event only where the
// producer decodes its accounts and it names one. ?kind= has long accepted
// more kinds than that, each named before its decode landed, or decoded with a
// subnet and no account. For every one of them the feed answered an empty
// list: that no subnet had ever registered or set weights, that no account had
// ever paid a fee. An empty list says the event never happened, so a kind here
// is refused instead, with where its events are.
//
// A KIND LEAVES THIS LIST IN THE CHANGE THAT INDEXES IT: the feed then answers
// for it and nothing else changes. When the list is empty the module goes.
import { INGESTED_EVENT_KINDS } from "./account-events.ts";
import type { RelationFamily } from "./relations-store.ts";

interface RawEvent {
  pallet: string;
  /** The relations feed that serves it by account (migration 0095 on). */
  relation?: RelationFamily;
}

const subtensor: RawEvent = { pallet: "SubtensorModule" };
const relation = (
  family: RelationFamily,
  pallet = "SubtensorModule",
): RawEvent => ({ pallet, relation: family });

export const UNINDEXED_EVENT_KINDS: Readonly<Record<string, RawEvent>> =
  Object.freeze({
    // Decoded, but naming a subnet or an amount and no account.
    Issued: { pallet: "Balances" },
    LiquidAlphaConsensusModeSet: subtensor,
    NetworkAdded: subtensor,
    NetworkRemoved: subtensor,
    SubnetIdentityRemoved: subtensor,
    SubnetIdentitySet: subtensor,
    WeightsSet: subtensor,
    // Not decoded into an account event.
    AllBalanceUnstakedAndTransferredToNewColdkey: relation("key_swap"),
    AxonInfoRemoved: subtensor,
    BasketRedeemed: subtensor,
    BurnSet: subtensor,
    ColdkeySwapAnnounced: relation("key_swap"),
    ColdkeySwapAnnouncementDelaySet: subtensor,
    ColdkeySwapCleared: relation("key_swap"),
    ColdkeySwapDisputed: relation("key_swap"),
    ColdkeySwapReannouncementDelaySet: subtensor,
    ColdkeySwapReset: relation("key_swap"),
    ColdkeySwapScheduled: relation("key_swap"),
    EvmKeyAssociated: relation("evm"),
    Faucet: subtensor,
    FeeRateSet: { pallet: "Swap" },
    GammaDepositClosed: relation("gamma"),
    GammaDepositDailySpendCapSet: relation("gamma"),
    GammaDepositSpenderSet: relation("gamma"),
    GammaEmissionMinted: relation("gamma"),
    GammaMoved: relation("gamma"),
    GammaSpendSkipped: relation("gamma"),
    GammaSpent: relation("gamma"),
    GroupExecutionSummary: relation("limit_order", "LimitOrders"),
    HotkeySwappedOnSubnet: relation("key_swap"),
    LendingBuyLongLockReduced: subtensor,
    LimitOrdersPalletStatusChanged: relation("limit_order", "LimitOrders"),
    LinkedOutputConsumed: relation("limit_order", "LimitOrders"),
    LinkedOutputPruned: relation("limit_order", "LimitOrders"),
    MultisigApproval: relation("multisig", "Multisig"),
    MultisigCancelled: relation("multisig", "Multisig"),
    MultisigExecuted: relation("multisig", "Multisig"),
    NeuronDeregistered: subtensor,
    NewMultisig: relation("multisig", "Multisig"),
    OrderSkipped: relation("limit_order", "LimitOrders"),
    PowRegistrationAllowed: subtensor,
    ProxyAdded: relation("proxy", "Proxy"),
    ProxyRemoved: relation("proxy", "Proxy"),
    PureCreated: relation("proxy", "Proxy"),
    PureKilled: relation("proxy", "Proxy"),
    RegistrationAllowed: subtensor,
    SubnetGammaEmissionSet: subtensor,
    SubnetOwnerHotkeySet: subtensor,
    SubnetOwnerRemark: subtensor,
    TaoUsdPriceFed: subtensor,
    TransactionFeePaid: { pallet: "TransactionPayment" },
    TransactionFeePaidWithAlpha: subtensor,
  });

/** The kinds a feed can answer for: what ?kind= is told it supports. */
export const INDEXED_FEED_KINDS: readonly string[] =
  INGESTED_EVENT_KINDS.filter((kind) => !(kind in UNINDEXED_EVENT_KINDS));

/** Why an event feed refuses ?kind=, or null for one it answers. An unknown
 * kind is refused before it can force a walk of the whole index. */
export function eventKindRefusal(kind: unknown): string | null {
  if (kind === null || kind === undefined) return null;
  const name = String(kind);
  const raw = Object.hasOwn(UNINDEXED_EVENT_KINDS, name)
    ? UNINDEXED_EVENT_KINDS[name]!
    : null;
  if (raw)
    return (
      `"${name}" events are not indexed in this feed, so it cannot say whether there are any. ` +
      `Read them from /api/v1/chain-events?pallet=${raw.pallet}&method=${name}` +
      (raw.relation
        ? `, or for one account from /api/v1/accounts/{ss58}/relations?family=${raw.relation}.`
        : ".")
    );
  if (!INDEXED_FEED_KINDS.includes(name))
    return `"${name}" is not a supported event kind. Supported: ${INDEXED_FEED_KINDS.join(", ")}.`;
  return null;
}
