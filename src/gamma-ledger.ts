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

import { decodeSs58 } from "./ss58.ts";
import {
  type GammaAccountRead,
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
  const stamps = [iso(read?.deposits ?? null), iso(read?.spends ?? null)]
    .filter((stamp): stamp is string => stamp !== null)
    .sort();
  return {
    schema_version: 1,
    ss58,
    deposits_observed_block: read?.deposits?.block ?? null,
    spends_observed_block: read?.spends?.block ?? null,
    captured_at: stamps.at(-1) ?? null,
    deposited: read?.deposits ? amounts(deposits, "is_owner", "balance") : null,
    spent: read?.spends ? amounts(spends, "is_spender", "amount") : null,
    received: read?.spends ? amounts(spends, "is_service", "amount") : null,
    deposits,
    spends,
  };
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
