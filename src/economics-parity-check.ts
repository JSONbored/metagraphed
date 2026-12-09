// The sampled economics answers held against chain storage at the block each
// answer names: a subnet's pool, the chain's economics, the gamma spend totals
// and a subnet's weight delegates, as the public API serves them, compared
// with the same storage read from a node at that block.
//
// The node's side runs through the capture's own readers, which render
// accounts as the API does, pinned to the answer's block, so a mismatch is the write, the read or the serve path
// disagreeing with the chain at one block, never two readings of a moving
// head. Each check is skipped, not failed, while its route has nothing
// sampled: the decline is the route's honest answer before its first capture.

import { loadChainGammaSnapshot } from "./chain-gamma-capture.ts";
import {
  loadChainSample,
  loadMechWeightDelegates,
  loadPoolSamples,
} from "./market-capture.ts";
import type { Rpc } from "./chain-storage-read.ts";

type Row = Record<string, unknown>;

export interface EconomicsParityDeps {
  rpc: Rpc;
  /** One public API read: the response's `data`, or null when it failed. */
  api: (path: string) => Promise<Row | null>;
  /** How many subnets and spend totals to sample. */
  sample?: number;
  random?: () => number;
  /** Waits between archive retries, injected by tests. */
  wait?: (ms: number) => Promise<void>;
}

/** An answer's block can be newer than the archive replica a request lands
 * on, which names no hash for it until it imports the block: asked again a
 * block time later, up to this many times, before that is a failure. */
const HASH_ATTEMPTS = 5;
const BLOCK_MS = 12_000;
const RPC_RETRY_DELAYS_MS = [2_000, 4_000];
const RETRYABLE_RPC_CODES = new Set([-32603, 429, 502, 503, 504]);

function isTransientArchiveFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const { cause } = error;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "number" &&
    RETRYABLE_RPC_CODES.has(cause.code)
  );
}

function retryArchiveReads(rpc: Rpc, wait: (ms: number) => Promise<void>): Rpc {
  return async (method, params) => {
    for (const delay of RPC_RETRY_DELAYS_MS) {
      try {
        return await rpc(method, params);
      } catch (error) {
        if (!isTransientArchiveFailure(error)) throw error;
      }
      await wait(delay);
    }
    return rpc(method, params);
  };
}

export interface EconomicsParityResult {
  summary: Record<string, number>;
  reasons: string[];
}

/** A rendered integer or decimal, with an exact decimal's trailing zeros
 * dropped, so `0.50` and `0.5` compare equal and nothing else does. */
export function canonicalDecimal(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  if (!/^-?[0-9]+(\.[0-9]+)?$/.test(text)) return null;
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** An rpc whose finalized head is `hash`, so a capture reader reads there. */
function pinned(rpc: Rpc, hash: string): Rpc {
  return (method, params) =>
    method === "chain_getFinalizedHead"
      ? Promise.resolve(hash)
      : rpc(method, params);
}

function pick<T>(
  items: readonly T[],
  count: number,
  random: () => number,
): T[] {
  const pool = [...items];
  const picked: T[] = [];
  while (picked.length < count && pool.length > 0)
    picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return picked;
}

export async function checkEconomicsParity(
  deps: EconomicsParityDeps,
): Promise<EconomicsParityResult> {
  const { api } = deps;
  const count = deps.sample ?? 5;
  const random = deps.random ?? Math.random;
  const reasons: string[] = [];
  const summary: Record<string, number> = {
    pools: 0,
    pool_values: 0,
    chain_values: 0,
    spends: 0,
    delegate_subnets: 0,
  };
  const wait =
    deps.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const rpc = retryArchiveReads(deps.rpc, wait);
  const hashAt = async (block: number) => {
    for (let attempt = 1; ; attempt += 1) {
      const hash = await rpc("chain_getBlockHash", [block]);
      if (typeof hash === "string") return hash;
      if (attempt === HASH_ATTEMPTS)
        throw new Error(`no hash for block ${block}`);
      await wait(BLOCK_MS);
    }
  };
  const compare = (what: string, served: unknown, chain: unknown) => {
    if (canonicalDecimal(served) !== canonicalDecimal(chain))
      reasons.push(`${what}: served ${String(served)}, chain ${String(chain)}`);
  };

  // The gamma spend totals, whole, at the block the capture read them.
  const spends = await api("/api/v1/gamma/spends");
  const spendBlock = spends?.observed_block;
  let netuids: number[] = [];
  if (typeof spendBlock === "number") {
    const snapshot = await loadChainGammaSnapshot(
      undefined,
      pinned(rpc, await hashAt(spendBlock)),
    );
    netuids = snapshot.pools.map((pool) => pool.netuid);
    const chain = new Map(
      (snapshot.spent ?? []).map((row) => [
        `${row.netuid}:${row.service}:${row.hotkey}`,
        row.amount,
      ]),
    );
    if (snapshot.spent === null)
      reasons.push(`spends: GammaSpent did not read whole at ${spendBlock}`);
    else if (spends!.spend_count !== snapshot.spent.length)
      reasons.push(
        `spends: served ${String(spends!.spend_count)} totals, chain holds ${snapshot.spent.length} at ${spendBlock}`,
      );
    const rows = Array.isArray(spends!.spends) ? (spends!.spends as Row[]) : [];
    for (const row of pick(rows, count, random)) {
      const id = `${row.netuid}:${row.service}:${row.hotkey}`;
      compare(
        `spend ${id} at ${spendBlock}`,
        row.amount,
        chain.get(id) ?? null,
      );
      summary.spends += 1;
    }
  }

  // A sample of subnets: each one's newest pool sample and weight delegates.
  for (const netuid of pick(netuids, count, random)) {
    const pool = await api(`/api/v1/subnets/${netuid}/pool`);
    const latest = pool?.latest as Row | null | undefined;
    if (latest && typeof latest.block_number === "number") {
      const hash = await hashAt(latest.block_number);
      const [chain] = await loadPoolSamples(rpc, hash, [netuid], {
        undecoded: 0,
      });
      for (const [column, value] of Object.entries(chain ?? {})) {
        if (column === "netuid" || value === undefined || !(column in latest))
          continue;
        compare(
          `subnet ${netuid} ${column} at ${latest.block_number}`,
          latest[column],
          value,
        );
        summary.pool_values += 1;
      }
      summary.pools += 1;
    }
    const delegates = await api(`/api/v1/subnets/${netuid}/weight-delegates`);
    if (typeof delegates?.observed_block === "number") {
      const all = await loadMechWeightDelegates(
        rpc,
        await hashAt(delegates.observed_block),
        { undecoded: 0 },
      );
      const chain = (all ?? [])
        .filter((row) => row.mechanismIndex % 4096 === netuid)
        .map(
          (row) =>
            `${Math.floor(row.mechanismIndex / 4096)}:${row.hotkey}:${row.delegate}`,
        )
        .sort();
      const served = ((delegates.delegates as Row[] | undefined) ?? [])
        .map((row) => `${row.mechanism}:${row.hotkey}:${row.delegate}`)
        .sort();
      if (served.join() !== chain.join())
        reasons.push(
          `subnet ${netuid} weight delegates at ${delegates.observed_block}: served ${served.length}, chain ${chain.length}`,
        );
      summary.delegate_subnets += 1;
    }
  }

  // The chain's economics at its newest sample.
  const economics = await api("/api/v1/chain/economics");
  const newest = economics?.latest as Row | null | undefined;
  if (newest && typeof newest.block_number === "number") {
    const sample = await loadChainSample(
      rpc,
      await hashAt(newest.block_number),
      { undecoded: 0 },
    );
    for (const [column, value] of Object.entries(sample)) {
      if (column === "block_hash" || !(column in newest)) continue;
      compare(
        `chain ${column} at ${newest.block_number}`,
        newest[column],
        value,
      );
      summary.chain_values += 1;
    }
  }

  return { summary, reasons };
}
