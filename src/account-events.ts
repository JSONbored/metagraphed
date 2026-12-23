// Shapes first-party chain events into the public account-event contract.
// The module defines row decoders and response formatting for the readers.
import {
  FEED_PAGINATION,
  clampLimit,
  clampOffset,
} from "../workers/request-params.ts";
import { resolvePriceAtTx, type PriceBasis } from "./price-at-tx.ts";
import { loadAccountHistoryColdTier } from "./account-history-cold-tier.ts";
import { taoCellOrNull } from "./lib/rao.ts";

// Page-size ceiling, single-sourced in route-limits.ts so the contract's
// published `maximum` and this route's enforcement cannot drift (#9127).
import {
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX,
} from "./route-limits.ts";
export {
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX,
};

// The SubtensorModule events the poller indexes — entity-relevant only, which
// keeps volume ~1 MB/day (not ~100 MB/day). Kept in sync with fetch-events.py
// EXTRACTORS; positional field order verified against live finney (2026-06-21).
export const INDEXED_EVENT_KINDS = [
  "NeuronRegistered",
  "StakeAdded",
  "StakeRemoved",
  "StakeMoved",
  "AxonServed",
  "PrometheusServed",
  "WeightsSet",
  "RootClaimed",
];

// The FULL set of event kinds the poller actually ingests (scripts/fetch-events.py
// EXTRACTORS) — a superset of INDEXED_EVENT_KINDS that also covers subnet
// lifecycle, delegation, key-rotation, and the native Balances.Transfer feed.
// Used to validate the public ?kind= filter so an unknown kind 400s instead of
// forcing a full index walk. MUST stay in sync with fetch-events.py EXTRACTORS;
// scoping validation to INDEXED_EVENT_KINDS alone would wrongly reject valid kinds.
export const INGESTED_EVENT_KINDS = [
  ...INDEXED_EVENT_KINDS,
  // Stake moved between two coldkeys (#2556). Ingestible for the kind filter but
  // deliberately NOT in INDEXED_EVENT_KINDS: only the origin leg (origin_coldkey,
  // hotkey, origin_netuid, amount) fits the shared account_events columns, so it
  // is not part of the minimal indexed core the way StakeAdded/Removed/Moved are.
  "StakeTransferred",
  "NeuronDeregistered",
  "NetworkAdded",
  "NetworkRemoved",
  "RegistrationAllowed",
  "PowRegistrationAllowed",
  "BurnSet",
  "SubnetOwnerHotkeySet",
  "DelegateAdded",
  "TakeDecreased",
  "TakeIncreased",
  "HotkeySwapped",
  "ColdkeySwapped",
  "ColdkeySwapScheduled",
  // #2555 forward-compat: absent finney spec 424 today; ?kind= accepts once runtime emits
  "AxonInfoRemoved",
  "Faucet",
  "Transfer",
  // Fee-payer events retain their identities; generic TAO/alpha amounts stay null.
  "TransactionFeePaid",
  "TransactionFeePaidWithAlpha",
  // Found by the 2026-07-14/15 exhaustive decode audit: indexer-rs's Rust
  // extract() (apps/indexer-rs/src/main.rs) has always curated these -- field
  // values decode correctly (SS58/numbers, never raw) -- but the JS serving
  // allowlist never learned their names, so ?kind= 400ed on them and they fell
  // into the "other" event-summary bucket despite being high-frequency
  // (TimelockedWeightsCommitted alone was ~27% of one subnet's weekly volume).
  // CRV3WeightsCommitted/Revealed are TimelockedWeights*'s predecessor variant
  // (superseded on the current runtime, confirmed absent from a live 1000-event
  // sample) -- included for historical blocks indexer-rs may still have
  // processed under the older runtime spec.
  "CRV3WeightsCommitted",
  "CRV3WeightsRevealed",
  "TimelockedWeightsCommitted",
  "TimelockedWeightsRevealed",
  "AutoStakeAdded",
  "StakeSwapped",
  // Native substrate frame/balances Event enum, not SubtensorModule-specific.
  "Deposit",
  "Withdraw",
  "Reserved",
  "Unreserved",
  "Endowed",
  "DustLost",
  "Issued",
  // Subnet leasing (#6718, pallet_subtensor::subnets::leasing) + the standalone Crowdloan
  // pallet it's built on -- a crowdfunded, time-boxed primary market for NEW subnets,
  // distinct from SubnetOwnerHotkeySet (an existing subnet changing hands).
  "SubnetLeaseCreated",
  "SubnetLeaseTerminated",
  "SubnetLeaseDividendsDistributed",
  // Crowdloan.Created is deliberately excluded (matches indexer-rs's extract() -- it
  // declares a cap/end with no tao moved yet, so there's no account amount to curate).
  "Contributed",
  "Withdrew",
  // Child-hotkey delegation graph (#6722, part of epic #6721,
  // pallet_subtensor::staking::set_children) -- the lifecycle event log,
  // companion to the live-state routes (#6723) which read current
  // ChildKeys/ParentKeys storage directly rather than deriving from this
  // history. SetChildren (fired when a scheduled change is actually
  // APPLIED, vs SetChildrenScheduled's "a change was requested") is
  // deliberately excluded -- matches indexer-rs's extract() reasoning: it
  // carries no new information the Scheduled event didn't already record.
  "SetChildrenScheduled",
  "ChildKeyTakeSet",
  // Beta-basket and collateral runtimes. Multi-leg amounts, fund shares,
  // thresholds and forfeiture estimates remain available in chain-event args.
  "BasketDeposited",
  "BasketStakedIn",
  "BasketClaimed",
  "BasketHoldingConverted",
  "BetaBaselineStamped",
  "BasketAlphaWrittenOff",
  "SubnetLeaseDividendSkipped",
  "SharePoolDenominatorReconciled",
  "BasketSwapped",
  "BasketClaimDustSkipped",
  "CollateralLocked",
  "MinCollateralSet",
  "LiquidAlphaConsensusModeSet",
  // The Gamma subsystem (#13164, runtime v490) -- forward-compat like the
  // #2555 kinds above: these land in the chain core's events as the chain
  // fires them (app.gamma_events, meant for a structured decode, was never
  // written and is dropped by migration 0094). Named here so ?kind= accepts
  // them instead of 400ing on a kind the chain demonstrably fires.
  "GammaMinted",
  "GammaMoved",
  "GammaDepositClosed",
  "GammaDepositSpenderSet",
  "GammaDepositDailySpendCapSet",
  "GammaSpent",
  "GammaSpendSkipped",
  "SubnetGammaEmissionSet",
  "GammaEmissionMinted",
  // Spec 498's coldkey balance ledger (SubtensorModule.GammaBalances): gamma
  // moved from a coldkey's balance to a deposit, back, or to another
  // coldkey. The poller's account-events decode names their accounts and
  // netuid; the amount stays in the raw event (no TAO moves).
  "GammaDeposited",
  "GammaWithdrawn",
  "GammaTransferred",
  // The on-chain service-URL registry (#13164, SubtensorModule.Services) --
  // same forward-compat footing as the Gamma kinds above.
  "ServiceSet",
  "ServiceRemoved",
  // The v490 balancer-based Swap pallet's one event (#13165, Swap.FeeRateSet)
  // -- same forward-compat footing as the Gamma kinds above: it lands
  // raw-only in chain_detail_chain_events today, and the structured decode
  // lands with the engine. Named here so ?kind= accepts it the day the
  // producer emits it instead of 400ing on a kind the chain demonstrably
  // fires.
  "FeeRateSet",
  // The LimitOrders pallet's nine event kinds (#13165, runtime v490) -- same
  // forward-compat footing as the Gamma kinds above: they land raw-only in
  // chain_detail_chain_events today (OrderExecuted has 8.4M-block-range
  // live history -- see docs/block-explorer-data-model.md's census), and the
  // structured decode (into the shared account_events columns) lands with
  // the engine; the order book reads the state schema's relation events.
  "OrderExecuted",
  "OrderSkipped",
  "OrderCancelled",
  "OrderApproved",
  "GroupExecutionSummary",
  "LimitOrdersPalletStatusChanged",
  "LinkedOutputRecorded",
  "LinkedOutputConsumed",
  "LinkedOutputPruned",
  // The on-chain EVM key association (#13165,
  // SubtensorModule.AssociatedEvmAddress) -- same forward-compat footing as
  // the kinds above: the associations themselves are read from
  // state.evm_associations (migration 0095).
  "EvmKeyAssociated",
  // The on-chain TAO/USD oracle feed (#13164, SubtensorModule.TaoUsdPrice)
  // -- same forward-compat footing again.
  "TaoUsdPriceFed",
  // The v2 coldkey-swap announcement plane (#13166, runtime v490) -- same
  // forward-compat footing as the kinds above: these land raw-only in
  // chain_detail_chain_events today, and the structured decode (into
  // app.coldkey_swap_announcements / the shared account_events columns)
  // lands with the engine. Named here so ?kind= accepts them the day the
  // producer emits them instead of 400ing on kinds the chain demonstrably
  // fires.
  "ColdkeySwapAnnounced",
  "ColdkeySwapReset",
  "ColdkeySwapDisputed",
  "ColdkeySwapCleared",
  "ColdkeySwapAnnouncementDelaySet",
  "ColdkeySwapReannouncementDelaySet",
  "AllBalanceUnstakedAndTransferredToNewColdkey",
  // The per-subnet hotkey swap (#13166, writing the HotkeySuccessor /
  // HotkeyRoot lineage this slice serves) -- same forward-compat footing.
  "HotkeySwappedOnSubnet",
  // The Proxy and Multisig pallets (#13166, runtime v490) -- same
  // forward-compat footing as the kinds above: these land raw-only in
  // chain_detail_chain_events today, and the structured decode (into
  // app.proxies / the shared account_events columns) lands with the engine.
  // Every name verified against live Finney v490 metadata.
  "ProxyAdded",
  "ProxyRemoved",
  "PureCreated",
  "PureKilled",
  "NewMultisig",
  "MultisigApproval",
  "MultisigExecuted",
  "MultisigCancelled",
  // Conviction locks (spec 498: coldkey, hotkey or hotkeys, netuid, and
  // the locked alpha), identities (ChainIdentitySet names the coldkey,
  // SubnetIdentitySet / SubnetIdentityRemoved the netuid) and the coldkey
  // swap's arbitration extension: the poller's account-events decode names
  // each one's accounts and subnet, as it does the LimitOrders kinds above.
  "StakeLocked",
  "StakeUnlocked",
  "LockMoved",
  "PerpetualLockUpdated",
  "ChainIdentitySet",
  "ArbitrationPeriodExtended",
  "SubnetIdentitySet",
  "SubnetIdentityRemoved",
  // Spec 499's disassociate_hotkey: a coldkey releases a hotkey it no longer
  // uses (SubtensorModule.HotkeyDisassociated { coldkey, hotkey }). The
  // poller's account-events decode names both accounts, so ?kind= accepts it
  // from the block the runtime first fires it.
  "HotkeyDisassociated",
  // Runtime 602's redeem_basket pays a holder's basket shares to free balance
  // (BasketClaimed stakes them on root). It names the validator hotkey, the
  // coldkey and the TAO paid.
  "BasketRedeemed",
  // Runtime 601: an owner coldkey's note on its subnet, and the lock a buy
  // long's collateral sale reduced (coldkey, hotkey, netuid, alpha).
  "SubnetOwnerRemark",
  "LendingBuyLongLockReduced",
  // Lending policy has no holder. Only the position events are indexed.
  "PositionOpened",
  "PositionClosed",
  "InterestCharged",
  "ShortDefaulted",
  "ShortExpired",
  "ShortOverdue",
  "ShortSettledOnDissolution",
  "PositionRekeyed",
  "BuyLongOpened",
  "BuyLongClosed",
  "BuyLongDefaulted",
  "BuyLongExpired",
  "ShortLifted",
  "ShortLiftReturned",
  "CollateralReturnedToOwnerHotkey",
  "CollateralReturnRefused",
  "LongOpened",
  "LongClosed",
  "LongInterestCharged",
  "LongDefaulted",
  "LongExpired",
  "LongSettledOnDissolution",
  "ShortSqueezeBurned",
  // Runtime 508's shorts collateralized by root stake: (who, netuid, hotkey,
  // amount). Indexed by the holder and the subnet, with the staked hotkey.
  "ShortRootCollateralLocked",
  "ShortRootCollateralDrawn",
  "ShortRootCollateralReleased",
];

export const SUBNET_EVENT_SUMMARY_WINDOWS: Record<string, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
};
export const DEFAULT_SUBNET_EVENT_SUMMARY_WINDOW = "30d";

export const EVENT_KIND_CATEGORIES: Record<string, string> = {
  NeuronRegistered: "registration",
  NeuronDeregistered: "registration",
  NetworkAdded: "registration",
  NetworkRemoved: "registration",
  RegistrationAllowed: "registration",
  PowRegistrationAllowed: "registration",
  Faucet: "registration",
  StakeAdded: "stake",
  StakeRemoved: "stake",
  StakeMoved: "stake",
  StakeTransferred: "stake",
  AxonServed: "serving",
  PrometheusServed: "serving",
  AxonInfoRemoved: "serving",
  WeightsSet: "consensus",
  RootClaimed: "consensus",
  DelegateAdded: "delegation",
  TakeDecreased: "delegation",
  TakeIncreased: "delegation",
  HotkeySwapped: "identity",
  HotkeyDisassociated: "identity",
  ColdkeySwapped: "identity",
  ColdkeySwapScheduled: "identity",
  SubnetOwnerHotkeySet: "governance",
  BurnSet: "governance",
  Transfer: "transfer",
  CRV3WeightsCommitted: "consensus",
  CRV3WeightsRevealed: "consensus",
  TimelockedWeightsCommitted: "consensus",
  TimelockedWeightsRevealed: "consensus",
  AutoStakeAdded: "stake",
  StakeSwapped: "stake",
  Deposit: "transfer",
  Withdraw: "transfer",
  Reserved: "transfer",
  Unreserved: "transfer",
  Endowed: "transfer",
  DustLost: "transfer",
  Issued: "transfer",
  // Subnet leasing/crowdloan (#6718) -- same bucket as SubnetOwnerHotkeySet/BurnSet:
  // who controls/creates a subnet is a governance-adjacent concern.
  SubnetLeaseCreated: "governance",
  SubnetLeaseTerminated: "governance",
  SubnetLeaseDividendsDistributed: "governance",
  Contributed: "governance",
  Withdrew: "governance",
  // Child-hotkey delegation graph (#6722) -- same bucket as TakeDecreased/
  // TakeIncreased above: a delegation-relationship change, not a stake
  // movement itself.
  SetChildrenScheduled: "delegation",
  ChildKeyTakeSet: "delegation",
  BasketDeposited: "stake",
  BasketStakedIn: "stake",
  BasketClaimed: "stake",
  BasketHoldingConverted: "stake",
  BetaBaselineStamped: "stake",
  BasketAlphaWrittenOff: "stake",
  SubnetLeaseDividendSkipped: "governance",
  SharePoolDenominatorReconciled: "stake",
  BasketSwapped: "stake",
  BasketClaimDustSkipped: "stake",
  CollateralLocked: "stake",
  MinCollateralSet: "governance",
  LiquidAlphaConsensusModeSet: "governance",
  // Every remaining ingested kind is filed explicitly (tests/account-events
  // test "every ingested kind has a category"), so no kind the poller writes
  // falls into "other" by omission:
  // - fees and balance movements are transfers;
  // - gamma, locks, limit orders and their linked outputs move stake;
  // - services are serving;
  // - pallet and rate settings are governance;
  // - proxies, multisigs, EVM keys, chain/subnet identity and the coldkey-swap
  //   lifecycle decide who controls an account, so they are identity;
  // - the TAO/USD oracle feed belongs to no account concern and stays "other".
  TransactionFeePaid: "transfer",
  TransactionFeePaidWithAlpha: "transfer",
  GammaMinted: "stake",
  GammaMoved: "stake",
  GammaDepositClosed: "stake",
  GammaDepositSpenderSet: "governance",
  GammaDepositDailySpendCapSet: "governance",
  GammaSpent: "stake",
  GammaSpendSkipped: "stake",
  SubnetGammaEmissionSet: "governance",
  GammaEmissionMinted: "stake",
  GammaDeposited: "stake",
  GammaWithdrawn: "stake",
  GammaTransferred: "stake",
  ServiceSet: "serving",
  ServiceRemoved: "serving",
  FeeRateSet: "governance",
  OrderExecuted: "stake",
  OrderSkipped: "stake",
  OrderCancelled: "stake",
  OrderApproved: "stake",
  GroupExecutionSummary: "stake",
  LimitOrdersPalletStatusChanged: "governance",
  LinkedOutputRecorded: "stake",
  LinkedOutputConsumed: "stake",
  LinkedOutputPruned: "stake",
  EvmKeyAssociated: "identity",
  TaoUsdPriceFed: "other",
  ColdkeySwapAnnounced: "identity",
  ColdkeySwapReset: "identity",
  ColdkeySwapDisputed: "identity",
  ColdkeySwapCleared: "identity",
  ColdkeySwapAnnouncementDelaySet: "governance",
  ColdkeySwapReannouncementDelaySet: "governance",
  AllBalanceUnstakedAndTransferredToNewColdkey: "identity",
  HotkeySwappedOnSubnet: "identity",
  ArbitrationPeriodExtended: "identity",
  ProxyAdded: "identity",
  ProxyRemoved: "identity",
  PureCreated: "identity",
  PureKilled: "identity",
  NewMultisig: "identity",
  MultisigApproval: "identity",
  MultisigExecuted: "identity",
  MultisigCancelled: "identity",
  StakeLocked: "stake",
  StakeUnlocked: "stake",
  LockMoved: "stake",
  PerpetualLockUpdated: "stake",
  ChainIdentitySet: "identity",
  SubnetIdentitySet: "identity",
  SubnetIdentityRemoved: "identity",
  BasketRedeemed: "stake",
  SubnetOwnerRemark: "identity",
  LendingBuyLongLockReduced: "stake",
  PositionOpened: "lending",
  PositionClosed: "lending",
  InterestCharged: "lending",
  ShortDefaulted: "lending",
  ShortExpired: "lending",
  ShortOverdue: "lending",
  ShortSettledOnDissolution: "lending",
  PositionRekeyed: "lending",
  BuyLongOpened: "lending",
  BuyLongClosed: "lending",
  BuyLongDefaulted: "lending",
  BuyLongExpired: "lending",
  ShortLifted: "lending",
  ShortLiftReturned: "lending",
  CollateralReturnedToOwnerHotkey: "lending",
  CollateralReturnRefused: "lending",
  LongOpened: "lending",
  LongClosed: "lending",
  LongInterestCharged: "lending",
  LongDefaulted: "lending",
  LongExpired: "lending",
  LongSettledOnDissolution: "lending",
  ShortSqueezeBurned: "lending",
  ShortRootCollateralLocked: "lending",
  ShortRootCollateralDrawn: "lending",
  ShortRootCollateralReleased: "lending",
};

function toIso(ms: unknown): string | null {
  // the store can return the INTEGER observed_at as a numeric string; coerce first, and
  // require n > 0 so a null/blank/zero/invalid cell stays null instead of epoch
  // 1970. Mirrors the toIso guards in blocks.ts (#2708) and extrinsics.ts
  // (#2714).
  if (ms == null) return null;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

// Coerce a block height or index cell to a non-negative integer, or null when
// missing, non-finite, or negative — chain positions are never negative.
function toBlockNumber(value: unknown): number | null {
  if (value == null) return null;
  // Blank cells coerce via Number("") → 0; trim rejects "" / whitespace-only.
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Round a TAO sum to rao precision (9 dp), preserving null — so a D1 SUM(fee_tao)
// never leaks accumulated IEEE-754 float noise into the payload. Mirrors `toTao`
// in src/chain-analytics.ts (which rounds the SAME signer-total-fee value for
// /chain/signers + /chain/fees); kept null-preserving here because the activity
// aggregate is null on a cold store, not 0.

function toTaoOrZero(value: unknown): number {
  return taoCellOrNull(value) ?? 0;
}

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function eventKindCategory(kind: string): string {
  return EVENT_KIND_CATEGORIES[kind] ?? "other";
}

export interface AccountEvent {
  matched_fields?: string[];
  /** Native Balances.Transfer participants, also exposed by the transfer feed. */
  from?: string | null;
  to?: string | null;
  block_number: number | null;
  event_index: number | null;
  event_kind: string | null;
  hotkey: string | null;
  coldkey: string | null;
  netuid: number | null;
  uid: number | null;
  amount_tao: number | null;
  alpha_amount: number | null;
  observed_at: string | null;
  extrinsic_index: number | null;
  /** #8369: TAO per alpha for this specific trade, null when not derivable
   * (non-swap events, root, malformed legs). See src/price-at-tx.ts. */
  price_at_tx: number | null;
  price_basis: PriceBasis | null;
}

// One D1 account_events row → a clean API event object (#1347 consumes this).
export function formatAccountEvent(
  row: Record<string, unknown> | null | undefined,
): AccountEvent | null {
  if (!row || typeof row !== "object") return null;
  const hotkey = (row.hotkey as string | null | undefined) ?? null;
  const coldkey = (row.coldkey as string | null | undefined) ?? null;
  return {
    block_number: toBlockNumber(row.block_number),
    event_index: toBlockNumber(row.event_index),
    event_kind: (row.event_kind as string | null | undefined) ?? null,
    hotkey,
    coldkey,
    ...(row.event_kind === "Transfer" ? { from: hotkey, to: coldkey } : {}),
    // Coerce netuid / uid (D1 INTEGER columns, can return as numeric strings)
    // through toBlockNumber so a bare `?? null` pass-through never leaks the
    // string form into the API payload. Same shape as the coercion applied to
    // block_number / event_index / extrinsic_index directly below — and to the
    // sibling formatters in blocks.ts (#2435) and extrinsics.ts (#2439).
    netuid: toBlockNumber(row.netuid),
    uid: toBlockNumber(row.uid),
    // amount_tao / alpha_amount (D1 REAL columns) — coerce through toTaoOrNull
    // so a numeric string never leaks the string form into the JSON payload,
    // and SUM float noise is rounded to rao precision. Mirrors the coercion
    // applied in formatRegistration (#2487) and the sibling formatters.
    amount_tao: taoCellOrNull(row.amount_tao),
    alpha_amount: taoCellOrNull(row.alpha_amount),
    observed_at: toIso(row.observed_at),
    extrinsic_index: toBlockNumber(row.extrinsic_index),
    // #8369: derived from the two legs already on this row -- no join, no
    // extra query, so every endpoint that formats events gains the field at
    // zero read cost. Resolved from the RAW row (not the coerced values
    // above) so the guards in price-at-tx.ts see exactly what the database
    // returned.
    ...resolvePriceAtTx(row),
  };
}

// ---- Entity API builders (#1347) -------------------------------------------

// A flag column as a real boolean, in any store's spelling -- see
// toBooleanFlag in metagraph-neurons.ts for the measurement. This copy is the
// one with the strongest claim to the coercion: it renders rows from the
// lakehouse tier, which answers JSON rather than coming through a Postgres
// driver, so a 0/1 here is not hypothetical.
//
// NOT Boolean(value): a numeric string "0" is truthy and would invert the flag.
function toBooleanFlag(value: unknown): boolean {
  return Number(value) === 1;
}

export interface AccountRegistrationEntry {
  netuid: number | null;
  uid: number | null;
  stake_tao: number | null;
  voting_weight: number | null;
  validator_permit: boolean;
  active: boolean;
}

// One neurons-table row (subset) → an AccountRegistration: where this hotkey is
// currently registered + staked (the live cross-subnet footprint).
export function formatRegistration(
  row: Record<string, unknown> | null | undefined,
): AccountRegistrationEntry | null {
  if (!row || typeof row !== "object") return null;
  return {
    netuid: toBlockNumber(row.netuid),
    uid: toBlockNumber(row.uid),
    stake_tao: taoCellOrNull(row.stake_tao),
    voting_weight: taoCellOrNull(row.stake_tao),
    validator_permit: toBooleanFlag(row.validator_permit),
    active: toBooleanFlag(row.active),
  };
}

export interface AccountActivityModuleCount {
  call_module: string;
  count: number;
}

export interface AccountActivity {
  tx_count: number;
  last_tx_block: number | null;
  last_tx_at: string | null;
  total_fee_tao: number | null;
  modules_called: AccountActivityModuleCount[];
  // True when the pallet breakdown is incomplete or unavailable for known signings.
  modules_called_capped: boolean;
  /** Inclusive block bounds of the indexed signing count. */
  indexed_from_block?: number;
  indexed_through_block?: number;
  /** True when the observed count is a lower bound within those blocks. */
  tx_count_capped?: boolean;
}

// Newest-N window for activity.modules_called (a recency breakdown, not a
// total). tx_count / total_fee_tao / last_tx_* are uncapped all-time aggregates
// (#8822); once tx_count exceeds this window, sum(modules_called[].count) no
// longer equals tx_count, so formatAccountActivity sets modules_called_capped.
export const ACCOUNT_ACTIVITY_MODULES_WINDOW = 1000;

// Cross-subnet account summary: event-history aggregates (from account_events,
// matched by hotkey OR coldkey) joined to current registrations (from neurons,
// by hotkey). `agg` is the single aggregate row; kinds/registrations/recent are
// row arrays. Null-safe on a cold/absent store (returns a schema-stable zero).
// Signing-activity sub-object (#1847) from the extrinsics tier, by signer.
// tx_count / total_fee_tao / last_tx_* are all-time aggregates over every
// extrinsic this address has signed (`extrinsics` has no retention policy);
// modules_called is the pallet mix over the newest ACCOUNT_ACTIVITY_MODULES_WINDOW
// only, with modules_called_capped true when that window is incomplete.
// Matched by signer only — an account queried by a key that did not sign
// won't line up with the account_events aggregates (which match hotkey OR
// coldkey). Null-safe on a cold store: tx_count 0, modules_called_capped false,
// others null, modules_called [].
export function formatAccountActivity(
  agg: Record<string, unknown> | null | undefined,
  modules: Array<Record<string, unknown>> | null | undefined,
): AccountActivity {
  const a = agg || {};
  const txCount = toBlockNumber(a.tx_count) ?? 0;
  return {
    tx_count: txCount,
    last_tx_block: toBlockNumber(a.last_tx_block),
    last_tx_at: toIso(a.last_tx_at),
    total_fee_tao: taoCellOrNull(a.total_fee_tao),
    modules_called: (modules || [])
      .filter((m) => m && m.call_module)
      .map((m) => ({
        call_module: m.call_module as string,
        count: toBlockNumber(m.count) ?? 0,
      })),
    // `> WINDOW` (not `>=`): an account with EXACTLY WINDOW extrinsics is
    // complete — matching the event_scan_capped reasoning above (#8822).
    modules_called_capped: txCount > ACCOUNT_ACTIVITY_MODULES_WINDOW,
  };
}

export interface AccountSummaryEventKind {
  kind: string;
  count: number;
}

/** State which fields actually matched this address. The same account can
 * occupy both slots. The two slots describe transfer endpoints only on
 * Balances.Transfer, and otherwise retain their original field names. */
function accountMatches(events: AccountEvent[], ss58: string): AccountEvent[] {
  for (const event of events) {
    const transfer = event.event_kind === "Transfer";
    const fields: string[] = [];
    if (event.hotkey === ss58) fields.push(transfer ? "from" : "hotkey");
    if (event.coldkey === ss58) fields.push(transfer ? "to" : "coldkey");
    event.matched_fields = fields;
  }
  return events;
}

export interface AccountSummaryResult {
  schema_version: 1;
  ss58: string;
  event_count: number;
  subnet_count: number;
  event_scan_capped: boolean;
  first_block: number | null;
  last_block: number | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  event_kinds: AccountSummaryEventKind[];
  registrations: AccountRegistrationEntry[];
  recent_events: AccountEvent[];
  activity: AccountActivity;
}

export function buildAccountSummary(
  ss58: string,
  {
    agg,
    kinds,
    scanned,
    complete,
    registrations,
    recent,
    activity,
    modules,
  }: {
    agg?: Record<string, unknown> | null;
    kinds?: Array<Record<string, unknown>> | null;
    scanned?: unknown;
    /**
     * Whether the aggregate covers the account's whole history (#11468).
     *
     * The reader that built it says so, rather than this function inferring it
     * from `scanned > CAP`. That inference was a proxy for "the lakehouse probe
     * stopped at CAP + 1" and it stopped holding when the projection began
     * answering above the cap: its totals are running sums folded forward from
     * a 2020 floor, so a large one is EXACT, and treating size as evidence of
     * truncation nulled `first_block`/`first_seen_at` on exactly the accounts
     * whose full history was known.
     *
     * Defaults to `undefined`, which keeps the old inference for every caller
     * that has no better evidence -- a bare `buildAccountSummary` over lakehouse
     * rows still reports `event_scan_capped` the way it always did.
     */
    complete?: boolean;
    registrations?: Array<Record<string, unknown>> | null;
    recent?: Array<Record<string, unknown>> | null;
    activity?: Record<string, unknown> | null;
    modules?: Array<Record<string, unknown>> | null;
  } = {},
): AccountSummaryResult {
  const a = agg || {};
  const eventCount = toBlockNumber(a.c) ?? 0;
  const scannedCount =
    scanned != null ? (toBlockNumber(scanned) ?? 0) : eventCount;
  // event_count / subnet_count / event_kinds are aggregated over the account's
  // newest ACCOUNT_EVENT_SUMMARY_SCAN_CAP events when a lakehouse probe answered,
  // and over its WHOLE history when the projection did. `scanned` is a probe
  // COUNT over CAP+1 in the first case: when it exceeds CAP the account has more
  // events than that window, so those totals are a lower bound and the window's
  // MIN(block_number) / MIN(observed_at) are its floor, not the account's all-time
  // first — flag it and null first_*. `> CAP` (not `>=`) means an account with
  // EXACTLY CAP events is complete (the probe found no extra row), so its totals +
  // first_* stay exact. last_* stay exact regardless (the newest events include
  // the latest).
  //
  // `complete` OVERRIDES THE SIZE TEST when the caller knows (#11468). The
  // projection's totals are exact at any magnitude, so a 208,423-event account is
  // not capped — it is fully counted, and its first_* are its real first event
  // rather than a window floor. Inferring truncation from the count alone would
  // discard the complete history on precisely the accounts that have one.
  const eventScanCapped =
    complete === true ? false : scannedCount > ACCOUNT_EVENT_SUMMARY_SCAN_CAP;
  return {
    schema_version: 1,
    ss58,
    event_count: eventCount,
    subnet_count: toBlockNumber(a.sc) ?? 0,
    event_scan_capped: eventScanCapped,
    first_block: eventScanCapped ? null : toBlockNumber(a.fb),
    last_block: toBlockNumber(a.lb),
    first_seen_at: eventScanCapped ? null : toIso(a.fo),
    last_seen_at: toIso(a.lo),
    event_kinds: (kinds || [])
      .filter((k) => k && k.kind)
      .map((k) => ({
        kind: k.kind as string,
        count: toBlockNumber(k.count) ?? 0,
      })),
    registrations: (registrations || [])
      .map(formatRegistration)
      .filter((r): r is AccountRegistrationEntry => Boolean(r)),
    recent_events: accountMatches(
      (recent || [])
        .map(formatAccountEvent)
        .filter((e): e is AccountEvent => Boolean(e)),
      ss58,
    ),
    activity: formatAccountActivity(activity, modules),
  };
}

export interface AccountEventsResult {
  schema_version: 1;
  ss58: string;
  event_count: number;
  limit: number | null;
  offset: number | null;
  next_cursor: string | null;
  events: AccountEvent[];
}

// Paginated event history for one account (newest first). next_cursor (#1851) is
// the opaque keyset token for the next page, or null at end-of-window.
export function buildAccountEvents(
  rows: Array<Record<string, unknown>> | null | undefined,
  ss58: string,
  {
    limit,
    offset,
    nextCursor,
  }: {
    limit?: number | null;
    offset?: number | null;
    nextCursor?: string | null;
  } = {},
): AccountEventsResult {
  const events = (rows || [])
    .map(formatAccountEvent)
    .filter((e): e is AccountEvent => Boolean(e));
  return {
    schema_version: 1,
    ss58,
    event_count: events.length,
    limit: limit ?? null,
    offset: offset ?? null,
    next_cursor: nextCursor ?? null,
    events: accountMatches(events, ss58),
  };
}

export interface SubnetEventsResult {
  schema_version: 1;
  netuid: number;
  event_count: number;
  limit: number | null;
  offset: number | null;
  next_cursor: string | null;
  events: AccountEvent[];
}

// The first-party chain-event stream for one subnet (#1345 block explorer):
// the same account_events rows, filtered by netuid instead of account. Mirrors
// buildAccountEvents — newest-first, schema-stable zero for a cold/unknown subnet.
export function buildSubnetEvents(
  rows: Array<Record<string, unknown>> | null | undefined,
  netuid: number,
  {
    limit,
    offset,
    nextCursor,
  }: {
    limit?: number | null;
    offset?: number | null;
    nextCursor?: string | null;
  } = {},
): SubnetEventsResult {
  const events = (rows || [])
    .map(formatAccountEvent)
    .filter((e): e is AccountEvent => Boolean(e));
  return {
    schema_version: 1,
    netuid,
    event_count: events.length,
    limit: limit ?? null,
    offset: offset ?? null,
    next_cursor: nextCursor ?? null,
    events,
  };
}

interface CategorySummary {
  category: string;
  event_count: number;
  kind_count: number;
  amount_tao: number;
  alpha_amount: number;
  first_block: number | null;
  last_block: number | null;
  first_observed_at: string | null;
  last_observed_at: string | null;
}

function emptyCategory(category: string): CategorySummary {
  return {
    category,
    event_count: 0,
    kind_count: 0,
    amount_tao: 0,
    alpha_amount: 0,
    first_block: null,
    last_block: null,
    first_observed_at: null,
    last_observed_at: null,
  };
}

function mergeObserved(
  existing: number | null,
  next: unknown,
  choose: (a: number, b: number) => number,
): number | null {
  const nextValue = Number(next);
  if (!Number.isFinite(nextValue) || nextValue <= 0) return existing;
  if (existing == null) return nextValue;
  return choose(existing, nextValue);
}

export interface SubnetEventSummaryEventKind {
  event_kind: string;
  category: string;
  event_count: number;
  hotkey_count: number;
  coldkey_count: number;
  amount_tao: number;
  alpha_amount: number;
  first_block: number | null;
  last_block: number | null;
  first_observed_at: string | null;
  last_observed_at: string | null;
}

export interface SubnetEventSummaryResult {
  schema_version: 1;
  netuid: number;
  window: string | null;
  observed_at: string | null;
  total_events: number;
  kind_count: number;
  category_count: number;
  recent_event_count: number;
  limit: number | null;
  categories: CategorySummary[];
  event_kinds: SubnetEventSummaryEventKind[];
  recent_events: AccountEvent[];
}

// Windowed event summary for one subnet: compact kind/category counts plus a
// small newest-first evidence slice. This complements /subnets/{netuid}/events,
// which exposes the raw paginated feed.
export function buildSubnetEventSummary(
  kindRows: Array<Record<string, unknown>> | null | undefined,
  recentRows: Array<Record<string, unknown>> | null | undefined,
  netuid: number,
  { window, limit }: { window?: string | null; limit?: number | null } = {},
): SubnetEventSummaryResult {
  const eventKinds: SubnetEventSummaryEventKind[] = [];
  const categories = new Map<string, CategorySummary>();
  let latestObserved: number | null = null;
  for (const row of Array.isArray(kindRows) ? kindRows : []) {
    const kind =
      typeof row?.event_kind === "string" && row.event_kind.length > 0
        ? row.event_kind
        : null;
    if (!kind) continue;
    const category = eventKindCategory(kind);
    const eventCount = toCount(row.event_count);
    const amountTao = toTaoOrZero(row.amount_tao);
    const alphaAmount = toTaoOrZero(row.alpha_amount);
    const firstObservedMs = mergeObserved(
      null,
      row.first_observed_at,
      Math.min,
    );
    const lastObservedMs = mergeObserved(null, row.last_observed_at, Math.max);
    const shaped: SubnetEventSummaryEventKind = {
      event_kind: kind,
      category,
      event_count: eventCount,
      hotkey_count: toCount(row.hotkey_count),
      coldkey_count: toCount(row.coldkey_count),
      amount_tao: amountTao,
      alpha_amount: alphaAmount,
      first_block: toBlockNumber(row.first_block),
      last_block: toBlockNumber(row.last_block),
      first_observed_at: toIso(firstObservedMs),
      last_observed_at: toIso(lastObservedMs),
    };
    eventKinds.push(shaped);
    const summary = categories.get(category) ?? emptyCategory(category);
    summary.event_count += eventCount;
    summary.kind_count += 1;
    summary.amount_tao = toTaoOrZero(summary.amount_tao + amountTao);
    summary.alpha_amount = toTaoOrZero(summary.alpha_amount + alphaAmount);
    summary.first_block =
      summary.first_block == null
        ? shaped.first_block
        : shaped.first_block == null
          ? summary.first_block
          : Math.min(summary.first_block, shaped.first_block);
    summary.last_block =
      summary.last_block == null
        ? shaped.last_block
        : shaped.last_block == null
          ? summary.last_block
          : Math.max(summary.last_block, shaped.last_block);
    summary.first_observed_at = toIso(
      mergeObserved(
        summary.first_observed_at == null
          ? null
          : Date.parse(summary.first_observed_at),
        firstObservedMs,
        Math.min,
      ),
    );
    summary.last_observed_at = toIso(
      mergeObserved(
        summary.last_observed_at == null
          ? null
          : Date.parse(summary.last_observed_at),
        lastObservedMs,
        Math.max,
      ),
    );
    categories.set(category, summary);
    latestObserved = mergeObserved(latestObserved, lastObservedMs, Math.max);
  }
  eventKinds.sort(
    (a, b) =>
      b.event_count - a.event_count ||
      a.category.localeCompare(b.category) ||
      a.event_kind.localeCompare(b.event_kind),
  );
  const categoryList = [...categories.values()].sort(
    (a, b) =>
      b.event_count - a.event_count || a.category.localeCompare(b.category),
  );
  const recentEvents = (Array.isArray(recentRows) ? recentRows : [])
    .map(formatAccountEvent)
    .filter((e): e is AccountEvent => Boolean(e));
  for (const event of recentEvents) {
    latestObserved = mergeObserved(
      latestObserved,
      event.observed_at == null ? null : Date.parse(event.observed_at),
      Math.max,
    );
  }
  return {
    schema_version: 1,
    netuid,
    window: window ?? null,
    observed_at: toIso(latestObserved),
    total_events: eventKinds.reduce((sum, row) => sum + row.event_count, 0),
    kind_count: eventKinds.length,
    category_count: categoryList.length,
    recent_event_count: recentEvents.length,
    limit: limit ?? null,
    categories: categoryList,
    event_kinds: eventKinds,
    recent_events: recentEvents,
  };
}

export interface BlockEventsResult {
  schema_version: 1;
  ref: unknown;
  block_number: number | null;
  event_count: number;
  limit: number | null;
  offset: number | null;
  events: AccountEvent[];
}

// The decoded chain events in ONE block (#1852, block explorer): account_events
// filtered by block_number, in natural read order (event_index ASC). Mirrors
// buildBlockExtrinsics — ref is the original {ref} (numeric or 0x hash), so a
// cold/unknown ref returns schema-stable block_number:null + events:[].
export function buildBlockEvents(
  rows: Array<Record<string, unknown>> | null | undefined,
  ref: unknown,
  blockNumber: number | null,
  {
    limit,
    offset,
    totalCount,
  }: {
    limit?: number | null;
    offset?: number | null;
    /**
     * The block's TOTAL event count, when the caller knows it.
     *
     * `event_count` used to be `events.length` unconditionally -- the size of
     * the page, published under a name every consumer reads as the block's
     * total. Measured on block 8,771,446: ?limit=5 said 5, ?limit=100 said 100,
     * ?limit=320 said 237, so no page size revealed the real number and a
     * client could not tell when it had seen everything.
     *
     * Callers pass this only when they actually know it (the hot tier reads it
     * from the coverage register; the cold tier derives it when its page ran
     * short of the requested window, which proves the end was reached). When it
     * is genuinely unknown the page length is still the honest best answer for
     * a non-nullable field, and behaviour is unchanged.
     */
    totalCount?: number | null;
  } = {},
): BlockEventsResult {
  const events = (rows || [])
    .map(formatAccountEvent)
    .filter((e): e is AccountEvent => Boolean(e));
  const known =
    typeof totalCount === "number" &&
    Number.isFinite(totalCount) &&
    totalCount >= 0
      ? Math.trunc(totalCount)
      : null;
  return {
    schema_version: 1,
    ref: ref ?? null,
    block_number: blockNumber ?? null,
    event_count: known ?? events.length,
    limit: limit ?? null,
    offset: offset ?? null,
    events,
  };
}

export interface AccountDay {
  day: unknown;
  netuid: number | null;
  event_count: number | null;
  event_kinds: string[];
  first_block: number | null;
  last_block: number | null;
}

// One account_events_daily row → a clean API day object (#1854). Splits the
// event_kinds GROUP_CONCAT CSV back into an array.
export function formatAccountDay(
  row: Record<string, unknown> | null | undefined,
): AccountDay | null {
  if (!row || typeof row !== "object") return null;
  return {
    day: row.day ?? null,
    // Coerce netuid / event_count (D1 INTEGER columns, can return as numeric
    // strings) through toBlockNumber so a bare `?? null` pass-through never
    // leaks the string form into the API payload. Same shape as the coercion
    // applied in formatAccountEvent above (#2481) and the sibling formatters
    // in blocks.ts (#2435) / extrinsics.ts (#2439).
    netuid: toBlockNumber(row.netuid),
    event_count: toBlockNumber(row.event_count),
    event_kinds:
      typeof row.event_kinds === "string" && row.event_kinds.length > 0
        ? row.event_kinds.split(",").filter(Boolean)
        : [],
    first_block: toBlockNumber(row.first_block),
    last_block: toBlockNumber(row.last_block),
  };
}

export interface AccountHistoryResult {
  schema_version: 1;
  ss58: string;
  day_count: number;
  limit: number | null;
  offset: number | null;
  next_cursor: string | null;
  days: AccountDay[];
}

// The durable per-day activity series for one account (#1854), from the
// account_events_daily rollup (hotkey-keyed). NOTE the rollup writes only
// hotkey-attributed rows, so a coldkey-only ss58 returns zero days even when
// /events shows activity — surfaced in the route comment + contract description.
export function buildAccountHistory(
  rows: Array<Record<string, unknown>> | null | undefined,
  ss58: string,
  {
    limit,
    offset,
    nextCursor,
  }: {
    limit?: number | null;
    offset?: number | null;
    nextCursor?: string | null;
  } = {},
): AccountHistoryResult {
  const days = (rows || [])
    .map(formatAccountDay)
    .filter((d): d is AccountDay => Boolean(d));
  return {
    schema_version: 1,
    ss58,
    day_count: days.length,
    limit: limit ?? null,
    offset: offset ?? null,
    next_cursor: nextCursor ?? null,
    days,
  };
}

export interface AccountSubnetsResult {
  schema_version: 1;
  ss58: string;
  subnet_count: number;
  subnets: AccountRegistrationEntry[];
}

// The subnets where this account's hotkey is currently registered.
export function buildAccountSubnets(
  rows: Array<Record<string, unknown>> | null | undefined,
  ss58: string,
): AccountSubnetsResult {
  const subnets = (rows || [])
    .map(formatRegistration)
    .filter((s): s is AccountRegistrationEntry => Boolean(s));
  return {
    schema_version: 1,
    ss58,
    subnet_count: subnets.length,
    subnets,
  };
}

export interface AccountTransferEntry {
  block_number: number | null;
  event_index: number | null;
  from: string | null;
  to: string | null;
  amount_tao: number | null;
  direction: "sent" | "received" | null;
  observed_at: string | null;
}

export interface AccountTransfersResult {
  schema_version: 1;
  ss58: string;
  transfer_count: number;
  limit: number | null;
  offset: number | null;
  next_cursor: string | null;
  transfers: AccountTransferEntry[];
}

// Per-account native-TAO Transfer feed (#1850), newest first. Reshapes the
// account_events rows for event_kind='Transfer' — where the _transfer extractor
// overloads hotkey=from (sender) and coldkey=to (recipient) — into a clean
// directional {from, to, amount_tao, direction} ledger, hiding the column overload
// behind the contract. `direction` is derived per-row by comparing the queried
// ss58: it sent (== from) or received (== to). This is the native-TAO
// Balances.Transfer feed only, NOT a full balance ledger (stake flows are separate
// event kinds). Null-safe on a cold store.
//
// `direction` (the option) is an INTERNAL post-filter hint: the side the loader
// already filtered the SQL on (see loadAccountTransfers / handleAccountTransfers),
// NOT a free-form caller input. ONLY the exact strings `sent`/`received` force the
// label; every other value (`all`, omitted, junk) falls back to the per-row
// hotkey-first derivation. It must only be passed when the rows are guaranteed to
// be on that side — when set, every row is labeled with it. This fixes a
// self-transfer (from === to === ss58, i.e. hotkey === coldkey === ss58) returned
// by the received-side query, which the hotkey-first per-row derivation would
// otherwise mislabel `sent`, contradicting the requested filter (#2362).
//
// NOT price-at-tx enriched (#4332/6.3, which named this route as one of its
// two targets): a Balances.Transfer moves native TAO between accounts with no
// subnet/netuid involved at all, so there is no alpha price that could apply
// to a row here. See src/account-stake-moves.ts's header for the sibling
// route this WAS enriched on (StakeMoved rows are netuid-scoped).
export function buildAccountTransfers(
  rows: Array<Record<string, unknown>> | null | undefined,
  ss58: string,
  {
    limit,
    offset,
    nextCursor,
    direction,
  }: {
    limit?: number | null;
    offset?: number | null;
    nextCursor?: string | null;
    direction?: string | null;
  } = {},
): AccountTransfersResult {
  const fixedDirection: "sent" | "received" | null =
    direction === "sent" || direction === "received" ? direction : null;
  const transfers: AccountTransferEntry[] = (rows || [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      block_number: toBlockNumber(r.block_number),
      event_index: toBlockNumber(r.event_index),
      from: (r.hotkey as string | null | undefined) ?? null,
      to: (r.coldkey as string | null | undefined) ?? null,
      amount_tao: taoCellOrNull(r.amount_tao),
      direction:
        fixedDirection ??
        (r.hotkey === ss58 ? "sent" : r.coldkey === ss58 ? "received" : null),
      observed_at: toIso(r.observed_at),
    }));
  return {
    schema_version: 1,
    ss58,
    transfer_count: transfers.length,
    limit: limit ?? null,
    offset: offset ?? null,
    next_cursor: nextCursor ?? null,
    transfers,
  };
}

// ---- Account store read paths -------------------------------------------------
// One source of truth for the account SQL + pagination, shared by the REST
// handlers and the MCP account tools. `d1` is a (sql, params) => Promise<rows[]>
// runner; a cold/unbound DB yields [] → a schema-stable zero payload.

// Bound the account-summary EVENT aggregates: buildAccountSummary flags
// event_scan_capped when a probe COUNT over the account's newest events exceeds
// this cap, so the summary window stays bounded for high-volume coldkeys.
export const ACCOUNT_EVENT_SUMMARY_SCAN_CAP = 5000;

/** How many of the newest events the summary card carries inline.
 *
 * The card is a landing view, not a feed: /accounts/{ss58}/events is the paged
 * surface. Ten is enough to show what an account just did without turning the
 * summary into a second feed with its own cursor semantics to keep in sync. */
export const ACCOUNT_SUMMARY_RECENT_LIMIT = 10;

// ---- Account tail loaders (history, transfers) -----------------------------
// These complete the account chain-data surface for the MCP server, sharing the
// same loader pattern (clamp, cursor, schema-stable zero) as the other account
// read paths.

// Per-day activity series for one account, from the account_events_daily
// rollup. D1 fully eliminated (2026-07-17): account_events_daily is
// Postgres-only now (every caller tries the Postgres tier first) -- this is
// only reached on a tier miss, so it always returns the schema-stable empty
// shape. Clamps limit to 1-1000 (default 100); clamps offset to 0-1 000 000.
export async function loadAccountHistory(
  env: Env | null | undefined,
  ss58: string,
  {
    limit,
    offset,
    netuid,
    from,
    to,
    cursor,
  }: {
    limit?: string | number | null;
    offset?: string | number | null;
    netuid?: unknown;
    from?: string | null;
    to?: string | null;
    cursor?: unknown;
  } = {},
): Promise<AccountHistoryResult> {
  const lim = clampLimit(limit, FEED_PAGINATION);
  const off = clampOffset(offset);
  // Until #9315 this ignored netuid/from/to/cursor entirely and returned the
  // empty series unconditionally -- MCP and GraphQL passed all four and got a
  // zeroed page that silently answered a different question than the one asked.
  // They are forwarded now, and the lakehouse actually answers.
  const cold = await loadAccountHistoryColdTier(env, ss58, {
    limit: lim,
    offset: off,
    netuid,
    from,
    to,
    cursor,
  });
  return (
    cold ??
    buildAccountHistory([], ss58, {
      limit: lim,
      offset: off,
      nextCursor: null,
    })
  );
}

// loadAccountTransfers (the account_events store reader) was deleted
// (2026-07-17, D1 fully eliminated) -- account_events was already dropped
// from D1 production (#4772), so it had zero live callers; every real route
// calls buildAccountTransfers([], ...) directly.
