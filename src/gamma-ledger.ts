// The gamma ledger serving builders: the chain's spend totals and one
// account's gamma, shared by the REST handlers, the GraphQL resolvers and the
// MCP tools so the three surfaces cannot drift. Callers resolve the store (the
// native seam in gamma-ledger-store.ts) and hand its read in.
//
// The state is the chain's SubtensorModule.GammaSpent and GammaDeposits maps
// as the gamma capture last observed them whole. Before that capture has run
// there is nothing to measure, so the answer is the decline: null counts and
// totals with empty lists, never a zero. After it, an empty list is a
// measurement and its totals are "0". Gamma amounts are u64 atomic units, 10^9
// to the US dollar, as decimal strings; a sum may exceed u64 and stays exact.
//
// Spec 498's coldkey balances (GammaBalances) are the census lane's newest
// read of each current subnet, and a subnet's balance history is the sum of
// the three events that move them (gamma-ledger-store.ts), per UTC day.

import { decodeSs58 } from "./ss58.ts";
import {
  type GammaAccountRead,
  type GammaBalanceHistoryRead,
  type GammaDepositHistoryRead,
  type GammaLedgerObservation,
  type GammaSpendsRead,
  selectedGammaLedgerStore,
} from "./gamma-ledger-store.ts";
import { u64TextOrNull } from "./subnet-alpha-dividends.ts";

type Row = Record<string, unknown>;

function iso(observation: GammaLedgerObservation | null): string | null {
  if (!observation || !(observation.observed_at_ms > 0)) return null;
  return new Date(observation.observed_at_ms).toISOString();
}

function block(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function netuid(value: unknown): number | null {
  const parsed = block(value);
  return parsed !== null && parsed <= 65535 ? parsed : null;
}

function sum(values: readonly string[]): string {
  return values.reduce((total, value) => total + BigInt(value), 0n).toString();
}

/** A spend total, or null for a row that names no total the chain holds. */
function formatSpend(row: Row): Row | null {
  const id = netuid(row.netuid);
  const amount = u64TextOrNull(row.amount);
  const since = block(row.since_block);
  if (
    id === null ||
    amount === null ||
    since === null ||
    typeof row.service !== "string" ||
    typeof row.hotkey !== "string"
  )
    return null;
  return {
    netuid: id,
    service: row.service,
    hotkey: row.hotkey,
    amount,
    since_block: since,
  };
}

function formatDeposit(row: Row): Row | null {
  const id = netuid(row.netuid);
  const balance = u64TextOrNull(row.balance);
  const since = block(row.since_block);
  if (
    id === null ||
    balance === null ||
    since === null ||
    typeof row.hotkey !== "string" ||
    typeof row.coldkey !== "string"
  )
    return null;
  return {
    netuid: id,
    hotkey: row.hotkey,
    coldkey: row.coldkey,
    balance,
    daily_cap: u64TextOrNull(row.daily_cap),
    since_block: since,
    is_owner: row.owned === true,
    is_hotkey: row.held === true,
  };
}

function formatBalance(row: Row): Row | null {
  const id = netuid(row.netuid);
  const balance = u64TextOrNull(row.balance);
  const observed = block(row.observed_block);
  if (id === null || balance === null || observed === null) return null;
  return { netuid: id, balance, observed_block: observed };
}

const kept = (row: Row | null): row is Row => row !== null;

export function buildGammaSpends(read: GammaSpendsRead | null): Row {
  if (!read)
    return {
      schema_version: 1,
      observed_block: null,
      captured_at: null,
      spend_count: null,
      total_amount: null,
      spends: [],
    };
  const total = /^(0|[1-9][0-9]*)$/.test(read.total) ? read.total : null;
  return {
    schema_version: 1,
    observed_block: read.observation.block,
    captured_at: iso(read.observation),
    spend_count: read.count,
    total_amount: total,
    spends: read.rows.map(formatSpend).filter(kept),
  };
}

export function buildAccountGamma(
  read: GammaAccountRead | null,
  ss58: string,
): Row {
  const deposits = read?.deposits
    ? read.depositRows.map(formatDeposit).filter(kept)
    : [];
  const spends = read?.spends
    ? read.spendRows
        .map((row): Row | null => {
          const spend = formatSpend(row);
          return (
            spend && {
              ...spend,
              is_spender: row.made === true,
              is_service: row.received === true,
            }
          );
        })
        .filter(kept)
    : [];
  const amounts = (rows: Row[], flag: string, field: string) =>
    sum(
      rows.filter((row) => row[flag] === true).map((row) => String(row[field])),
    );
  const balances = read?.balances
    ? read.balanceRows.map(formatBalance).filter(kept)
    : [];
  const stamps = [
    iso(read?.deposits ?? null),
    iso(read?.spends ?? null),
    iso(read?.balances ?? null),
  ]
    .filter((stamp): stamp is string => stamp !== null)
    .sort();
  return {
    schema_version: 1,
    ss58,
    deposits_observed_block: read?.deposits?.block ?? null,
    spends_observed_block: read?.spends?.block ?? null,
    balances_observed_block: read?.balances?.block ?? null,
    captured_at: stamps.at(-1) ?? null,
    deposited: read?.deposits ? amounts(deposits, "is_owner", "balance") : null,
    spent: read?.spends ? amounts(spends, "is_spender", "amount") : null,
    received: read?.spends ? amounts(spends, "is_service", "amount") : null,
    balance: read?.balances
      ? sum(balances.map((row) => String(row.balance)))
      : null,
    deposits,
    spends,
    balances,
  };
}

/**
 * One subnet's GammaBalances per UTC day, summed from its movements: each day
 * a movement happened, the subnet's total held at no hotkey and how many
 * coldkeys held some, after that day's last movement. A day absent from the
 * series held the previous day's values. Null (the decline) before the
 * relations are derived whole, and when the movements do not sum to a
 * balance (a debit below zero), which no complete history produces.
 */
export function buildGammaBalanceHistory(
  read: GammaBalanceHistoryRead | null,
): Row | null {
  if (!read) return null;
  const held = new Map<string, bigint>();
  // Kept as balances move, so a day's point costs nothing per holder.
  let total = 0n;
  const days: Row[] = [];
  const move = (account: unknown, by: bigint): boolean => {
    if (typeof account !== "string") return false;
    const next = (held.get(account) ?? 0n) + by;
    if (next < 0n) return false;
    total += by;
    if (next === 0n) held.delete(account);
    else held.set(account, next);
    return true;
  };
  for (const event of read.events) {
    const amount = u64TextOrNull(event.amount);
    const at = block(event.block);
    if (amount === null || at === null || typeof event.day !== "string")
      return null;
    const by = BigInt(amount);
    if (event.from_balance === true && !move(event.account, -by)) return null;
    if (event.to_balance === true) {
      const to =
        event.method === "GammaTransferred"
          ? event.counterparty
          : event.account;
      if (!move(to, by)) return null;
    }
    const point = {
      day: event.day,
      total: total.toString(),
      holders: held.size,
      last_block: at,
    };
    if (days.at(-1)?.day === event.day) days[days.length - 1] = point;
    else days.push(point);
  }
  return { through_block: read.through_block, days };
}

/**
 * The chain's spend totals through the native seam, or null: for no store
 * bound, for a store read that failed, and before the first observation. All
 * three render as the same decline, since a caller cannot act differently on
 * them and an error body would turn a degraded tier into a hard failure.
 */
export async function loadGammaSpends(
  env: unknown,
): Promise<GammaSpendsRead | null> {
  const store = selectedGammaLedgerStore(env);
  if (!store) return null;
  try {
    return await store.spends();
  } catch (error) {
    console.error("gamma ledger store read failed:", error);
    return null;
  }
}

/** How each deposit-moving event changes the deposits, keyed by hotkey: the
 * relations feed's account and counterparty per kind (0095, 0115). */
function depositMoves(
  event: Row,
  amount: bigint,
): { hotkey: unknown; owner: unknown; by: bigint }[] | "close" | null {
  switch (event.method) {
    case "GammaMinted":
    case "GammaEmissionMinted":
    case "GammaDeposited":
      return [{ hotkey: event.counterparty, owner: event.account, by: amount }];
    case "GammaWithdrawn":
      return [
        { hotkey: event.counterparty, owner: event.account, by: -amount },
      ];
    case "GammaSpent":
      return [{ hotkey: event.account, owner: null, by: -amount }];
    case "GammaMoved":
      return [
        { hotkey: event.origin_hotkey, owner: event.account, by: -amount },
        { hotkey: event.counterparty, owner: event.account, by: amount },
      ];
    case "GammaTransferred":
      return [
        ...(event.origin_hotkey === null
          ? []
          : [
              {
                hotkey: event.origin_hotkey,
                owner: event.account,
                by: -amount,
              },
            ]),
        ...(event.destination_hotkey === null
          ? []
          : [
              {
                hotkey: event.destination_hotkey,
                owner: event.counterparty,
                by: amount,
              },
            ]),
      ];
    case "GammaDepositClosed":
      return "close";
    default:
      return null;
  }
}

/**
 * One subnet's gamma deposits per UTC day: the seed (GammaDeposits at the
 * block that applied spec 498) plus every deposit-moving event after it. The first day
 * is the seed's; each later day a deposit moved carries the subnet's total
 * held in deposits and how many coldkeys owned a nonzero deposit, after that
 * day's last movement. A day absent held the previous day's values. Null
 * (the decline) before the seed and the relations are whole, and when the
 * events do not sum onto the seed -- a debit below zero, a deposit closed
 * while it still held gamma, a deposit no event or seed row says the owner
 * of -- which no complete history produces.
 */
export function buildGammaDepositHistory(
  read: GammaDepositHistoryRead | null,
): Row | null {
  if (!read) return null;
  // The subnet's total and each owner's count of nonzero deposits are kept as
  // the deposits move, so a day's point costs nothing per deposit held: the
  // whole fold is one pass over the events (a subnet's history is capped at
  // GAMMA_BALANCE_EVENT_CAP of them, but may hold thousands of deposits).
  type Deposit = { owner: string | null; balance: bigint };
  const held = new Map<string, Deposit>();
  const owned = new Map<string, number>();
  let total = 0n;
  let ownerless = 0;
  const count = (deposit: Deposit, sign: 1 | -1) => {
    if (deposit.balance === 0n) return;
    total += sign === 1 ? deposit.balance : -deposit.balance;
    if (deposit.owner === null) {
      ownerless += sign;
      return;
    }
    const deposits = (owned.get(deposit.owner) ?? 0) + sign;
    if (deposits === 0) owned.delete(deposit.owner);
    else owned.set(deposit.owner, deposits);
  };
  const put = (hotkey: string, next: Deposit | null) => {
    const previous = held.get(hotkey);
    if (previous) count(previous, -1);
    if (next) {
      held.set(hotkey, next);
      count(next, 1);
    } else held.delete(hotkey);
  };
  for (const row of read.seed) {
    const balance = u64TextOrNull(row.balance);
    if (
      balance === null ||
      typeof row.hotkey !== "string" ||
      typeof row.coldkey !== "string"
    )
      return null;
    put(row.hotkey, { owner: row.coldkey, balance: BigInt(balance) });
  }
  const days: Row[] = [];
  /** The day's point after its last movement; false when a deposit holding
   * gamma names no owner. */
  const record = (day: string, at: number): boolean => {
    if (ownerless > 0) return false;
    const next = {
      day,
      total: total.toString(),
      depositors: owned.size,
      last_block: at,
    };
    if (days.at(-1)?.day === day) days[days.length - 1] = next;
    else days.push(next);
    return true;
  };
  // Every seed row names its owner, so the seed's own point always records.
  record(read.seed_day, read.seed_block);
  for (const event of read.events) {
    const at = block(event.block);
    if (at === null || typeof event.day !== "string") return null;
    const amount = u64TextOrNull(event.amount);
    const closes = event.method === "GammaDepositClosed";
    if (amount === null && !closes) return null;
    const moves = depositMoves(event, BigInt(amount ?? 0));
    if (moves === null) return null;
    if (moves === "close") {
      const hotkey = String(event.counterparty);
      if ((held.get(hotkey)?.balance ?? 0n) !== 0n) return null;
      put(hotkey, null);
    } else {
      for (const move of moves) {
        if (typeof move.hotkey !== "string") return null;
        const deposit = held.get(move.hotkey) ?? { owner: null, balance: 0n };
        const balance = deposit.balance + move.by;
        if (balance < 0n) return null;
        put(move.hotkey, {
          owner: typeof move.owner === "string" ? move.owner : deposit.owner,
          balance,
        });
      }
    }
    if (!record(event.day, at)) return null;
  }
  return {
    seed_block: read.seed_block,
    through_block: read.through_block,
    days,
  };
}

/** One subnet's deposit history through the same seam, or null as above. */
export async function loadGammaDepositHistory(
  env: unknown,
  netuid: number,
): Promise<GammaDepositHistoryRead | null> {
  const store = selectedGammaLedgerStore(env);
  if (!store) return null;
  try {
    return await store.depositHistory(netuid);
  } catch (error) {
    console.error("gamma ledger store read failed:", error);
    return null;
  }
}

/** One subnet's balance history through the same seam, or null as above. */
export async function loadGammaBalanceHistory(
  env: unknown,
  netuid: number,
): Promise<GammaBalanceHistoryRead | null> {
  const store = selectedGammaLedgerStore(env);
  if (!store) return null;
  try {
    return await store.balanceHistory(netuid);
  } catch (error) {
    console.error("gamma ledger store read failed:", error);
    return null;
  }
}

/** One account's gamma through the same seam, or null as above. The caller
 * has validated the address. */
export async function loadAccountGamma(
  env: unknown,
  ss58: string,
): Promise<GammaAccountRead | null> {
  const store = selectedGammaLedgerStore(env);
  const decoded = decodeSs58(ss58);
  if (!store || !decoded) return null;
  const hex = Array.from(decoded.publicKey, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  try {
    return await store.account(hex);
  } catch (error) {
    console.error("gamma ledger store read failed:", error);
    return null;
  }
}
