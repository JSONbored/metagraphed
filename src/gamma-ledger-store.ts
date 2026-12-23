// The gamma ledger store contract: the native seam the chain's spend totals
// (/api/v1/gamma/spends) and one account's gamma (/api/v1/accounts/{ss58}/gamma)
// read through. A key ABSENT from the env means "no store", which the builders
// render as the schema-stable decline; a key present with the wrong shape is a
// configuration error worth throwing on, not degrading over.

type Row = Record<string, unknown>;

/** When a state family was last observed whole: its block and epoch-ms. */
export interface GammaLedgerObservation {
  block: number;
  observed_at_ms: number;
}

export interface GammaSpendsRead {
  observation: GammaLedgerObservation;
  /** The current totals, largest first, store-capped. */
  rows: Row[];
  /** How many current totals the state holds, and their sum, uncapped. */
  count: number;
  total: string;
}

export interface GammaAccountRead {
  /** Null for a family the capture has not observed yet. */
  deposits: GammaLedgerObservation | null;
  spends: GammaLedgerObservation | null;
  /** The current deposits the account owns or is the hotkey of, each with
   * `owned` and `held` flags. */
  depositRows: Row[];
  /** The current spend totals the account made as the hotkey or received as
   * the service, each with `made` and `received` flags. */
  spendRows: Row[];
  /** The census pass (family subnet_accounts) GammaBalances was last read
   * in, and the account's nonzero balance on each current subnet. */
  balances: GammaLedgerObservation | null;
  balanceRows: Row[];
}

/** One subnet's GammaBalances movements from spec 498's three events
 * (GammaDeposited, GammaWithdrawn, GammaTransferred), oldest first, through
 * the block the relations are derived whole to. */
export interface GammaBalanceHistoryRead {
  through_block: number;
  events: Row[];
}

/** One subnet's deposits at the seed block (GammaDeposits read once at the
 * block that applied spec 498) and every deposit-moving Gamma event after it, oldest
 * first, through the block the relations are derived whole to. */
export interface GammaDepositHistoryRead {
  seed_block: number;
  /** The seed block's UTC day (YYYY-MM-DD). */
  seed_day: string;
  through_block: number;
  /** {netuid, hotkey, coldkey, balance}, keys as hex. */
  seed: Row[];
  /** {block, day, method, account, counterparty, amount, origin_hotkey,
   * destination_hotkey}, keys as hex, as the relations feed holds them. */
  events: Row[];
}

export interface GammaLedgerStore {
  /** Null until GammaSpent has been observed. */
  spends(): Promise<GammaSpendsRead | null>;
  /** One account by its 32-byte public key, as 64 lowercase hex digits. */
  account(publicKeyHex: string): Promise<GammaAccountRead>;
  /** Null until the relations are derived whole, and when the subnet's
   * movements exceed what one answer carries. */
  balanceHistory(netuid: number): Promise<GammaBalanceHistoryRead | null>;
  /** Null until the seed has landed and the relations are derived whole
   * after it, and when the subnet's movements exceed what one answer
   * carries. */
  depositHistory(netuid: number): Promise<GammaDepositHistoryRead | null>;
}

export function selectedGammaLedgerStore(
  env: unknown,
): GammaLedgerStore | null {
  if (!env || typeof env !== "object" || !("GAMMA_LEDGER_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).GAMMA_LEDGER_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).spends !== "function" ||
    typeof (store as Record<string, unknown>).account !== "function" ||
    typeof (store as Record<string, unknown>).balanceHistory !== "function" ||
    typeof (store as Record<string, unknown>).depositHistory !== "function"
  )
    throw new TypeError("Invalid native gamma ledger store");
  return store as GammaLedgerStore;
}
