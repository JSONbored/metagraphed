// One account feed -- a page, a (kind, subnet) fold or a bounded aggregate --
// from the chain core alone, which holds every account event from genesis
// (ADR 0033). A request the core cannot answer whole declines: with a native
// history owner configured, as `history_unavailable`.
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { requireRetainedHistoryAnswer } from "./retained-history-store.ts";
import {
  loadChainCoreAccountFeed,
  loadChainCoreAccountGroups,
} from "./chain-core-account-feed.ts";
import {
  mergeAccountFeedPage,
  mergeAccountFeedEntries,
  type AccountFeedSelector,
  type IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import {
  foldAccountFeedGroups,
  type AccountFeedGroup,
} from "./history-account-feed-groups.ts";
/** The account event kinds the newer runtime emits, which an account's compact
 * lifetime fold predates, and the first mainnet block that emits them. */
const RUNTIME_KINDS: ReadonlySet<string> = new Set([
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
]);
export const RUNTIME_KINDS_FIRST_BLOCK = 8_765_684;

/** One newest-first page of the selectors' merged rows. */
export function loadIndexedAccountFeedPage(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  limit: number,
  offset = 0,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<AccountEventsRow[] | null | undefined> {
  return requireRetainedHistoryAnswer(
    env,
    loadCoreAccountFeed(
      env,
      selectors,
      network,
      false,
      (streams) => mergeAccountFeedPage(streams, limit, offset),
      limit + offset,
    ),
  );
}

export async function loadIndexedAccountFeedGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<AccountFeedGroup[] | null | undefined> {
  // A fold the day rollup holds (migration 0093) comes from it; every other
  // fold reads the rows.
  const rolled = await loadChainCoreAccountGroups(env, selectors, network);
  if (rolled) return rolled;
  return requireRetainedHistoryAnswer(
    env,
    loadCoreAccountFeed(env, selectors, network, true, foldAccountFeedGroups),
  );
}

/** The newer runtime's account event kinds an account's compact lifetime fold
 * predates (src/account-summary-projection.ts), read from the first block
 * that emits them up to the fold's edge. The chain core decodes them from
 * genesis, so these are its rows; RootClaimed is folded already and is left
 * out of the kinds. Null when the core could
 * not answer (a configured history owner never serves a short fold), and
 * undefined only where neither is bound, which keeps the fold as it is. */
export async function loadRuntimeAccountSummaryGroups(
  env: unknown,
  account: string,
  observedEnd: number,
): Promise<AccountFeedGroup[] | null | undefined> {
  const groups = await loadIndexedAccountFeedGroups(
    env,
    (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account,
      blockStart: RUNTIME_KINDS_FIRST_BLOCK,
      observedEnd,
    })),
  ).catch(() => null);
  return (
    groups &&
    groups.filter((group) => RUNTIME_KINDS.has(String(group.event_kind)))
  );
}

/** Stream one complete selection into a bounded route aggregate. */
export function loadIndexedAccountFeedAggregate<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  consume: (rows: AsyncGenerator<AccountEventsRow>) => Promise<T>,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<T | null | undefined> {
  return requireRetainedHistoryAnswer(
    env,
    loadCoreAccountFeed(env, selectors, network, true, (streams) =>
      consume(mergeAccountFeedEntries(streams)),
    ),
  );
}

/** The core's answer, undefined where it cannot give one whole, or null when
 * the selection itself is out of budget. */
async function loadCoreAccountFeed<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  pageSize?: number,
): Promise<T | null | undefined> {
  if (selectors.length < 1 || selectors.length > (aggregate ? 4 : 2))
    return null;
  try {
    return await loadChainCoreAccountFeed(
      env,
      selectors,
      network,
      aggregate,
      consume,
      pageSize,
    );
  } catch {
    return null;
  }
}
