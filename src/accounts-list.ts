// Site-wide accounts leaderboard (#4324/5.3): every hotkey currently
// registered somewhere on the network, aggregated cross-subnet from the
// `neurons` store tier. Follows buildGlobalValidators (src/metagraph-neurons.ts)
// as its explicit precedent — the collection-level counterpart to
// /api/v1/validators — but is NOT validator-scoped: every registered hotkey
// appears here, miners included, with a role breakdown per entry.
//
// The neurons' stake_tao is voting weight (alpha + tao_weight * root), never
// priced or summed here. Capital comes from the stake capital seam (MET-7467):
// each listed address's own stake as a coldkey (its AlphaV2 shares valued
// through each pool, root included), its share of every pool's TAO, and per
// membership its own alpha in that hotkey's pool. Without the seam's read the
// capital keys stay null, never zero.
//
// Also distinct from account_events: this leaderboard deliberately only
// covers CURRENTLY-registered hotkeys (neurons is a live snapshot, overwritten
// on every refresh-metagraph run) — an address that only ever transferred TAO
// or delegated to someone else's validator, and never registered its own
// hotkey, never appears here. That is the same "hotkey-only" framing
// loadAccountPortfolio (src/account-portfolio.ts) and
// src/account-position-history.ts already carry for this exact reason — not
// a new gap this route introduces.

import { loadStoreAlphaPricesByNetuid } from "./metagraph-neurons.ts";
import { clampRowLimit } from "../workers/request-params.ts";
import {
  round9NonNegative,
  nonNegativeOrZero,
  raoBigToTao,
  toRaoBig,
} from "./lib/rao.ts";

// Page-size ceiling, single-sourced in route-limits.ts so the contract's
// published `maximum` and this route's enforcement cannot drift (#9127).
import {
  ACCOUNTS_LIST_LIMIT_DEFAULT,
  ACCOUNTS_LIST_LIMIT_MAX,
} from "./route-limits.ts";
import { recordOrNull } from "./read-store.ts";
import {
  oldestPriceStamp,
  STAKE_POOLS_CAPITAL_SOURCE,
  totalTao,
  type CapitalRow,
  type StakeCapitalStore,
} from "./stake-capital-store.ts";

/** Many addresses' own holdings from the stake capital seam. */
export interface AccountsCapital {
  byColdkey: Map<string, CapitalRow[]>;
  networkTao: number;
  capturedAt: number;
  /** Every account's own total in TAO (absent: holds nothing; null: holds
   * on an unpriced subnet). When present, a stake sort ranks by it, and
   * `byColdkey` need only hold the page's accounts. */
  totals?: ReadonlyMap<string, number | null>;
}
export { ACCOUNTS_LIST_LIMIT_DEFAULT, ACCOUNTS_LIST_LIMIT_MAX };
export const ACCOUNTS_LIST_SORTS = [
  "total_stake",
  "total_emission",
  "subnet_count",
  "uid_count",
  "validator_count",
  "stake_dominance",
  "last_active",
];
export const DEFAULT_ACCOUNTS_LIST_SORT = "total_stake";
// Cap the per-account subnets[] slice the same way buildGlobalValidators caps
// GlobalValidatorSubnet — an account registered on 100+ subnets should not
// balloon this leaderboard's payload; the account-portfolio/validator-detail
// routes already exist for the full per-subnet breakdown of one account.
const ACCOUNTS_LIST_SUBNET_LIMIT = 10;

function toIso(ms: number | null): string | null {
  if (ms == null) return null;
  const n = Number(ms);
  /* v8 ignore next -- defensive: both call sites only ever pass null or an
     already Number.isFinite-and->0-checked ms value (the accumulation loop's
     own capturedAt guard), so this re-check is provably unreachable today. */
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function nonNegativeInt(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

// Emission sums run in rao-integer BigInt space, not float space -- see
// src/lib/rao.ts for why, and for the shared overflow guard.

function primaryColdkey(coldkeys: Map<string, number>): string | null {
  const ranked = [...coldkeys.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  return ranked[0]?.[0] ?? null;
}

export interface AccountsListSubnetEntry {
  netuid: number;
  uid: number;
  /** The address's own alpha in this membership's pool (TAO on root); null
   * without the stake capital read. */
  stake_alpha: number | null;
  emission_alpha: number;
}

interface AccountAccumulator {
  hotkey: string;
  coldkeys: Map<string, number>;
  netuids: Set<number>;
  uidCount: number;
  validatorCount: number;
  emissionTotalRao: bigint;
  latestCapturedAt: number | null;
  latestBlockNumber: number | null;
  subnets: AccountsListSubnetEntry[];
}

export interface AccountsListEntry {
  hotkey: string;
  coldkey: string | null;
  coldkey_count: number;
  subnet_count: number;
  uid_count: number;
  validator_count: number;
  miner_count: number;
  total_stake_tao: number | null;
  total_emission_tao: number;
  latest_captured_at: string | null;
  latest_block_number: number | null;
  subnets: AccountsListSubnetEntry[];
  stake_dominance: number | null;
}

/** A legacy page's financial selection cannot be repaired after truncation. */
export function hasLegacyAccountsListCapital(value: unknown): boolean {
  const data = recordOrNull(value);
  if (!data || !Array.isArray(data.accounts)) return true;
  if (data.capital_source === STAKE_POOLS_CAPITAL_SOURCE) return false;
  return data.accounts.some((entry) => {
    const account = recordOrNull(entry);
    return (
      !account ||
      account.total_stake_tao !== null ||
      account.stake_dominance !== null ||
      !Array.isArray(account.subnets) ||
      account.subnets.some(
        (subnet) => recordOrNull(subnet)?.stake_alpha !== null,
      )
    );
  });
}

// A finite non-negative price, or null. Zero is a legal price (a fully
// drained pool values the alpha at nothing); negative/NaN are not.
function nullablePositivePrice(
  value: number | null | undefined,
): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function buildAccountEntry(
  entry: AccountAccumulator,
  capital: AccountsCapital | null,
): AccountsListEntry {
  const account: AccountsListEntry = {
    hotkey: entry.hotkey,
    coldkey: primaryColdkey(entry.coldkeys),
    coldkey_count: entry.coldkeys.size,
    subnet_count: entry.netuids.size,
    uid_count: entry.uidCount,
    validator_count: entry.validatorCount,
    miner_count: entry.uidCount - entry.validatorCount,
    total_stake_tao: null,
    stake_dominance: null,
    total_emission_tao: round9NonNegative(raoBigToTao(entry.emissionTotalRao)),
    latest_captured_at: toIso(entry.latestCapturedAt),
    latest_block_number: entry.latestBlockNumber,
    subnets: entry.subnets
      .sort((a, b) => a.netuid - b.netuid || a.uid - b.uid)
      .slice(0, ACCOUNTS_LIST_SUBNET_LIMIT),
  };
  return capital ? withAccountCapital(account, capital) : account;
}

function withAccountCapital(
  account: AccountsListEntry,
  capital: AccountsCapital,
): AccountsListEntry {
  const held = capital.byColdkey.get(account.hotkey) ?? [];
  const total = totalTao(held);
  return {
    ...account,
    total_stake_tao: total === null ? null : round9NonNegative(total),
    stake_dominance:
      total === null || !(capital.networkTao > 0)
        ? null
        : Math.round((total / capital.networkTao) * 1e9) / 1e9,
    subnets: account.subnets.map((subnet) => ({
      ...subnet,
      stake_alpha: round9NonNegative(
        held
          .filter(
            (row) =>
              row.hotkey === account.hotkey && row.netuid === subnet.netuid,
          )
          .reduce((sum, row) => sum + row.alpha, 0),
      ),
    })),
  };
}

const ACCOUNTS_LIST_SORT_FIELDS: Record<string, string> = {
  total_stake: "total_stake_tao",
  total_emission: "total_emission_tao",
  last_active: "latest_block_number",
};

/** The sorts that rank by an account's capital. */
const STAKE_SORTS = new Set(["total_stake", "stake_dominance"]);
/** What a stake sort ranks by when no capital could be read. */
const STAKE_UNAVAILABLE_SORT = "total_emission";

function normalizeAccountsSort(sort: string): string {
  return ACCOUNTS_LIST_SORTS.includes(sort) ? sort : DEFAULT_ACCOUNTS_LIST_SORT;
}

function accountSortValue(
  row: AccountsListEntry,
  key: string,
  capital: AccountsCapital | null,
): number {
  if (capital?.totals && STAKE_SORTS.has(key)) {
    // The same values buildAccountEntry would give from every position.
    const total = capital.totals.has(row.hotkey)
      ? (capital.totals.get(row.hotkey) as number | null)
      : 0;
    if (total === null) return Number.NEGATIVE_INFINITY;
    if (key === "total_stake") return round9NonNegative(total);
    return capital.networkTao > 0
      ? Math.round((total / capital.networkTao) * 1e9) / 1e9
      : Number.NEGATIVE_INFINITY;
  }
  const field = ACCOUNTS_LIST_SORT_FIELDS[key] ?? key;
  const value = recordOrNull(row)?.[field];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : Number.NEGATIVE_INFINITY;
}

/** The provenance of a body whose capital the seam produced (MET-7467). */
export interface AccountsCapitalProvenance {
  capital_source: typeof STAKE_POOLS_CAPITAL_SOURCE | null;
  stake_captured_at: string | null;
  stake_priced_at: string | null;
}

export interface AccountsListResult extends AccountsCapitalProvenance {
  schema_version: 1;
  /** The sort the page is ranked by. */
  sort: string;
  /** Present only when `sort` is not the sort asked for, and why. */
  sort_unavailable_reason?: string;
  limit: number;
  captured_at: string | null;
  block_number: number | null;
  account_count: number;
  accounts: AccountsListEntry[];
}

export interface AccountsSnapshot extends AccountsCapitalProvenance {
  captured_at: string | null;
  block_number: number | null;
  accounts: AccountsListEntry[];
}

function capitalProvenance(
  capital: AccountsCapital | null,
  accounts: readonly AccountsListEntry[],
): AccountsCapitalProvenance {
  if (!capital)
    return {
      capital_source: null,
      stake_captured_at: null,
      stake_priced_at: null,
    };
  return {
    capital_source: STAKE_POOLS_CAPITAL_SOURCE,
    stake_captured_at:
      capital.capturedAt > 0
        ? new Date(capital.capturedAt).toISOString()
        : null,
    stake_priced_at: oldestPriceStamp(
      accounts.flatMap(
        (account) => capital.byColdkey.get(account.hotkey) ?? [],
      ),
    ),
  };
}

/**
 * Aggregate the complete neuron snapshot once, before any transport-specific
 * sort or limit is applied.
 *
 * Both the public sortable leaderboard and the website directory derive from
 * this canonical shape. Keeping the expensive cross-subnet fold here means a
 * directory containing several rankings does not repeat it once per ranking.
 */
export function buildAccountsSnapshot(
  rows: ReadonlyArray<Record<string, unknown>> | null | undefined,
  {
    priceByNetuid,
    capital = null,
  }: {
    priceByNetuid: Map<number, number | null>;
    /** The stake capital seam's read, or null: capital keys stay null. */
    capital?: AccountsCapital | null;
  },
): AccountsSnapshot {
  const accountsByHotkey = new Map<string, AccountAccumulator>();
  let latestCapturedAt: number | null = null;
  let latestBlockNumber: number | null = null;

  for (const row of Array.isArray(rows) ? rows : []) {
    const hotkey =
      typeof row?.hotkey === "string" && row.hotkey.length > 0
        ? row.hotkey
        : null;
    const netuid = nonNegativeInt(row?.netuid);
    const uid = nonNegativeInt(row?.uid);
    if (!hotkey || netuid == null || uid == null) continue;

    const emission = nonNegativeOrZero(row?.emission_tao);
    const isValidator = Number(row?.validator_permit) === 1;
    const capturedAt =
      row?.captured_at == null ? null : Number(row.captured_at);
    const blockNumber = nonNegativeInt(row?.block_number);

    let entry = accountsByHotkey.get(hotkey);
    if (!entry) {
      entry = {
        hotkey,
        coldkeys: new Map(),
        netuids: new Set(),
        uidCount: 0,
        validatorCount: 0,
        emissionTotalRao: 0n,
        latestCapturedAt: null,
        latestBlockNumber: null,
        subnets: [],
      };
      accountsByHotkey.set(hotkey, entry);
    }
    if (typeof row?.coldkey === "string" && row.coldkey.length > 0) {
      entry.coldkeys.set(
        row.coldkey,
        (entry.coldkeys.get(row.coldkey) ?? 0) + 1,
      );
    }
    entry.netuids.add(netuid);
    entry.uidCount += 1;
    if (isValidator) entry.validatorCount += 1;
    const price =
      netuid === 0 ? 1 : nullablePositivePrice(priceByNetuid.get(netuid));
    if (price != null) {
      entry.emissionTotalRao += toRaoBig(emission * price);
    }
    if (capturedAt != null && Number.isFinite(capturedAt) && capturedAt > 0) {
      if (
        entry.latestCapturedAt == null ||
        capturedAt > entry.latestCapturedAt ||
        (capturedAt === entry.latestCapturedAt &&
          blockNumber != null &&
          (entry.latestBlockNumber == null ||
            blockNumber > entry.latestBlockNumber))
      ) {
        entry.latestCapturedAt = capturedAt;
        entry.latestBlockNumber = blockNumber;
      }
      if (
        latestCapturedAt == null ||
        capturedAt > latestCapturedAt ||
        (capturedAt === latestCapturedAt &&
          blockNumber != null &&
          (latestBlockNumber == null || blockNumber > latestBlockNumber))
      ) {
        latestCapturedAt = capturedAt;
        latestBlockNumber = blockNumber;
      }
    }
    entry.subnets.push({
      netuid,
      uid,
      stake_alpha: null,
      emission_alpha: round9NonNegative(emission),
    });
  }

  const accounts = [...accountsByHotkey.values()].map((entry) =>
    buildAccountEntry(entry, capital),
  );
  return {
    captured_at: toIso(latestCapturedAt),
    block_number: latestBlockNumber,
    ...capitalProvenance(capital, accounts),
    accounts,
  };
}

// Shape every currently-registered hotkey's cross-subnet footprint into a
// paginated, sortable leaderboard. `rows` is one row per (netuid, uid) —
// every neurons row, not just validator_permit=1 ones (that's
// buildGlobalValidators' job). Null-safe: no rows (cold store) yields a
// schema-stable empty leaderboard.
export function buildAccountsList(
  rows: ReadonlyArray<Record<string, unknown>> | null | undefined,
  {
    sort = DEFAULT_ACCOUNTS_LIST_SORT,
    limit = ACCOUNTS_LIST_LIMIT_DEFAULT,
    priceByNetuid,
    capital = null,
  }: {
    sort?: string;
    limit?: number | string;
    /** REQUIRED, never defaulted -- see BuildGlobalValidatorsOptions (#9051). */
    priceByNetuid: Map<number, number | null>;
    capital?: AccountsCapital | null;
  },
): AccountsListResult {
  return rankAccountsPage(
    buildAccountsSnapshot(rows, { priceByNetuid, capital }),
    normalizeAccountsSort(sort),
    limit,
    capital,
  );
}

function rankAccountsPage(
  snapshot: AccountsSnapshot,
  sort: string,
  limit: number | string,
  capital: AccountsCapital | null,
): AccountsListResult {
  // Floor at 0, not 1: an explicit limit=0 returns an empty leaderboard
  // rather than one row nobody asked for. clampRowLimit is that rule.
  const normalizedLimit = clampRowLimit(
    limit,
    ACCOUNTS_LIST_LIMIT_DEFAULT,
    ACCOUNTS_LIST_LIMIT_MAX,
  );
  // A stake sort with no capital read has no stake figure to rank by: every
  // account would tie, and the page would claim a ranking it does not hold.
  // It ranks by the sort it can honour instead, and says so.
  const unranked =
    STAKE_SORTS.has(sort) && capital === null && snapshot.accounts.length > 0;
  const appliedSort = unranked ? STAKE_UNAVAILABLE_SORT : sort;
  // A null sort value ranks last; ties order by hotkey.
  const accounts = [...snapshot.accounts].sort(
    (a, b) =>
      accountSortValue(b, appliedSort, capital) -
        accountSortValue(a, appliedSort, capital) ||
      a.hotkey.localeCompare(b.hotkey),
  );

  return {
    schema_version: 1,
    sort: appliedSort,
    ...(unranked
      ? {
          sort_unavailable_reason: `${sort} needs each account's stake, which could not be read; ranked by ${STAKE_UNAVAILABLE_SORT} instead`,
        }
      : {}),
    limit: normalizedLimit,
    captured_at: snapshot.captured_at,
    block_number: snapshot.block_number,
    account_count: accounts.length,
    capital_source: snapshot.capital_source,
    stake_captured_at: snapshot.stake_captured_at,
    stake_priced_at: snapshot.stake_priced_at,
    accounts: accounts.slice(0, normalizedLimit),
  };
}

/**
 * Read the stake capital for one page and apply it to the ranked rows.
 * A stake sort first ranks every account by its own total (one aggregate
 * row per holder, no positions); any other sort ranks without capital. Then
 * only the page's accounts have their positions read, so a request's cost
 * follows its `limit`, not the registered population. The membership fold
 * and sort run once. Null when the requested capital read is unavailable.
 */
export async function readAccountsListPage(
  store: Pick<StakeCapitalStore, "accountsHoldings" | "accountsTotals">,
  rows: ReadonlyArray<Record<string, unknown>> | null | undefined,
  {
    sort = DEFAULT_ACCOUNTS_LIST_SORT,
    limit = ACCOUNTS_LIST_LIMIT_DEFAULT,
    priceByNetuid,
    waitForTotalsRefresh = false,
  }: {
    sort?: string;
    limit?: number | string;
    priceByNetuid: Map<number, number | null>;
    waitForTotalsRefresh?: boolean;
  },
): Promise<AccountsListResult | null> {
  const normalizedSort = normalizeAccountsSort(sort);
  const snapshot = buildAccountsSnapshot(rows, { priceByNetuid });
  let ranking: AccountsCapital | null = null;
  if (STAKE_SORTS.has(normalizedSort)) {
    const ranked = await store.accountsTotals(
      snapshot.accounts.map((account) => account.hotkey),
      waitForTotalsRefresh ? { waitForRefresh: true } : undefined,
    );
    if (!ranked) return null;
    ranking = {
      byColdkey: new Map(),
      networkTao: ranked.networkTao,
      capturedAt: 0,
      totals: ranked.totals,
    };
  }
  const page = rankAccountsPage(snapshot, normalizedSort, limit, ranking);
  const holdings = await store.accountsHoldings(
    page.accounts.map((account) => account.hotkey),
    { includeYield: false },
  );
  if (!holdings) return null;
  return {
    ...page,
    ...capitalProvenance(holdings, page.accounts),
    accounts: page.accounts.map((account) =>
      withAccountCapital(account, holdings),
    ),
  };
}

// store read path shared by the REST handler and (future) MCP tool — same
// pattern as loadGlobalValidators. `d1` is a (sql, params) => Promise<rows[]>
// runner; a cold/unbound DB returns [] -> a schema-stable empty leaderboard.
export async function loadAccountsList(
  runner: (
    sql: string,
    params: unknown[],
  ) => Promise<Array<Record<string, unknown>>>,
  {
    sort = DEFAULT_ACCOUNTS_LIST_SORT,
    limit = ACCOUNTS_LIST_LIMIT_DEFAULT,
  }: {
    sort?: string;
    limit?: number | string;
  } = {},
): Promise<AccountsListResult> {
  const [rows, priceByNetuid] = await Promise.all([
    runner(
      "SELECT netuid, uid, hotkey, coldkey, validator_permit, emission_tao, " +
        "block_number, captured_at FROM neurons " +
        "WHERE hotkey IS NOT NULL " +
        "ORDER BY hotkey ASC, netuid ASC, uid ASC",
      [],
    ),
    // #9051: retain the emission-only pricing from the snapshot stores mirror.
    loadStoreAlphaPricesByNetuid(runner),
  ]);
  return buildAccountsList(rows, { sort, limit, priceByNetuid });
}
