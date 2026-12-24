// The account performance seam: an account's own stake, its balance and the
// prices, each as it stood at a list of historical blocks. Its PostgreSQL
// implementation is src/db/state-account-performance.ts, kept out of the
// routes' graph by this seam.

/** One historical block the account is valued at. */
export interface PerformanceMark {
  block: number;
  /** The block's time, epoch ms. */
  ms: number;
}

/** One (hotkey, subnet) pair the account held at a mark. */
export interface PerformancePosition {
  hotkey: string;
  netuid: number;
  /** Whether the account owns the hotkey now. */
  owned: boolean;
}

export interface PerformanceHolding {
  /** Indexes into `positions` and the marks asked for. */
  position: number;
  mark: number;
  /** Shares held, 0 once the holding closed. */
  shares: number;
  /** The block the shares were observed at: later events are not in them. */
  seen: number;
}

export interface PerformanceStateRead {
  /** First block whose stake shares are held whole. */
  stake_from: number | null;
  /** More positions than one read holds: nothing else was read. */
  overflow: boolean;
  positions: PerformancePosition[];
  holdings: PerformanceHolding[];
  /** Alpha-rao per share, and the epoch observation it was read at. */
  rates: { position: number; mark: number; rate: number; block: number }[];
  /** Free plus reserved rao, and the block it was last observed changed. */
  balances: { mark: number; rao: number; seen: number }[];
  /** Spot TAO per alpha. */
  prices: { netuid: number; mark: number; price: number }[];
  usd: { mark: number; usd: number }[];
  /** Each registration of a held netuid, oldest first. */
  tenures: { netuid: number; from: number; to: number | null }[];
  /** Each held subnet's newest pool. */
  pools: {
    netuid: number;
    tao_in: number;
    alpha_in: number;
    fee: number;
    observed_ms: number;
  }[];
  /** Hotkeys the account owns now, capped. */
  owned_hotkeys: string[];
  /** Of the hotkeys asked about, the ones the account owns now. */
  owned_named: string[];
}

export interface AccountPerformanceStore {
  /** The account at each mark, with prices for its own and `netuids`, and
   * which of `hotkeys` it owns. */
  read(
    account: string,
    marks: readonly PerformanceMark[],
    netuids: readonly number[],
    hotkeys: readonly string[],
  ): Promise<PerformanceStateRead>;
}

export function selectedAccountPerformanceStore(
  env: unknown,
): AccountPerformanceStore | null {
  const store =
    env && typeof env === "object"
      ? (env as Record<string, unknown>).ACCOUNT_PERFORMANCE_STORE
      : undefined;
  return store && typeof (store as AccountPerformanceStore).read === "function"
    ? (store as AccountPerformanceStore)
    : null;
}
