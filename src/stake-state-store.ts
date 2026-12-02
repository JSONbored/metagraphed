// The stake state seam (ADR 0029 phase 3): what the holder, nominator,
// position and top-holder loaders ask before the app ledgers they read. Its PostgreSQL
// implementation is src/db/state-stake-reads.ts, kept out of the routes'
// graph by this seam. Each read answers null until the producer has observed
// the families it rests on, and the loader then reads what it read before.

type Row = Record<string, unknown>;

/** Rows in the shape the loader's own statement selected, with the pool
 * stamp it gated on (epoch ms). */
export interface StakeStateRead {
  rows: Row[];
  capturedAt: number | null;
}

export interface StakeStateStore {
  /** One subnet's holders by alpha, capped, and the whole-set aggregate. */
  subnetHolders(
    netuid: number,
    limit: number,
  ): Promise<(StakeStateRead & { aggregate: Row }) | null>;
  /** Every subnet's holder concentration. */
  chainHolders(): Promise<StakeStateRead | null>;
  /** One hotkey's delegators, one row per (coldkey, netuid). */
  validatorNominators(hotkey: string): Promise<StakeStateRead | null>;
  /** One coldkey's positions (hotkey, netuid, share_fraction, alpha,
   * captured_at), at most `limit`; alpha is the position's own alpha, priced
   * against its pool's TotalHotkeyAlpha (null when the pool has no epoch row);
   * capturedAt is the ledger's stamp. */
  accountPositions(
    coldkey: string,
    limit: number,
  ): Promise<StakeStateRead | null>;
  /** The top-holder leaderboard's holdings: the union of the `cap` largest
   * accounts by free balance, by delegated stake priced in TAO and by their
   * sum, each row `{ss58, free_tao, delegated_tao, total_tao}`; capturedAt is
   * the oldest observation they rest on. */
  topHoldings(cap: number): Promise<StakeStateRead | null>;
}

export function selectedStakeStateStore(env: unknown): StakeStateStore | null {
  const store =
    env && typeof env === "object"
      ? (env as Record<string, unknown>).STAKE_STATE_STORE
      : undefined;
  return store && typeof (store as StakeStateStore).subnetHolders === "function"
    ? (store as StakeStateStore)
    : null;
}
