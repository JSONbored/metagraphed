// The sampled economics answers held against chain storage at the block each
// answer names: a subnet's pool, Gamma, balancer, alpha assets and services,
// the chain's economics, the gamma spend totals and deposits, a subnet's
// weight delegates and the TAO/USD oracle, as the public API serves them,
// compared with the same storage read from a node at that block.
//
// The node's side runs through the capture's own readers, which render
// accounts as the API does, pinned to the answer's block, so a mismatch is
// the write, the read or the serve path disagreeing with the chain at one
// block, never two readings of a moving head. A route that names no block is
// held against the capture whose stamp it carries: the Gamma, balancer and
// alpha-asset answers against the pool sample they were read from, the
// services and deposits against the gamma spend capture. One whose stamp
// moved between the reads is skipped, not failed. Each check is skipped, not
// failed, while its route has nothing sampled: the decline is the route's
// honest answer before its first capture.
//
// The stake-flow leaderboard sums a window of events no archive read can
// replay cheaply, so it is held to its own arithmetic instead: the network
// rollup agrees with its subnets.

import {
  type ChainGammaSnapshot,
  decodeTaoUsdPrice,
  loadChainGammaSnapshot,
} from "./chain-gamma-capture.ts";
import {
  loadChainSample,
  loadMechWeightDelegates,
  loadPoolSamples,
} from "./market-capture.ts";
import type { Rpc } from "./chain-storage-read.ts";
import { bytesToHex, storageMapPrefix } from "./twox-storage-key.ts";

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

/** Each served Gamma field and the capture's subnet value behind it. */
const GAMMA_FIELDS = [
  ["enabled", "enabled"],
  ["price", "price"],
  ["pending_emission", "pending"],
  ["unconverted_emission", "unconverted"],
  ["whitelisted", "whitelisted"],
] as const;
/** Each served balancer field and the pool-sample column behind it. */
const SWAP_FIELDS = [
  ["tao_reservoir", "balancer_tao"],
  ["alpha_reservoir", "balancer_alpha"],
  ["fee_rate", "fee_rate"],
  ["balancer_quote", "balancer_quote"],
] as const;
/** Each served alpha-asset field and the pool-sample column behind it. */
const ALPHA_ASSET_FIELDS = [
  ["total_issuance", "alpha_issuance"],
  ["burned", "alpha_burned"],
  ["recycled", "alpha_recycled"],
] as const;
/** The deposits route's own cap: a list that reaches it is not the whole
 * map, so it is not compared as one. */
const DEPOSITS_CAP = 1024;
const TAO_USD_PRICE_KEY = bytesToHex(
  storageMapPrefix("SubtensorModule", "TaoUsdPrice"),
);
/** The stake-flow figures are rounded to 1e-9 TAO where they are rendered. */
const STAKE_FLOW_ROUNDING_TAO = 1e-9;

/** Two served values the same: flags exactly, numbers as canonical
 * decimals. */
function sameValue(served: unknown, chain: unknown): boolean {
  if (typeof served === "boolean" || typeof chain === "boolean")
    return served === chain;
  return canonicalDecimal(served) === canonicalDecimal(chain);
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
    gamma_values: 0,
    swap_values: 0,
    alpha_asset_values: 0,
    service_subnets: 0,
    deposits: 0,
    oracle_feeds: 0,
    stake_flow_values: 0,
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

  const compareFields = (
    what: string,
    pairs: readonly (readonly [string, string])[],
    served: Row,
    chain: object,
  ) => {
    let compared = 0;
    for (const [field, column] of pairs) {
      const value = (chain as Record<string, unknown>)[column];
      if (value === undefined) continue;
      if (!sameValue(served[field], value))
        reasons.push(
          `${what} ${field}: served ${String(served[field])}, chain ${String(value)}`,
        );
      compared += 1;
    }
    return compared;
  };

  // The gamma spend totals, whole, at the block the capture read them.
  const spends = await api("/api/v1/gamma/spends");
  const spendBlock = spends?.observed_block;
  let netuids: number[] = [];
  let snapshot: ChainGammaSnapshot | null = null;
  if (typeof spendBlock === "number") {
    snapshot = await loadChainGammaSnapshot(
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
  // The capture the spends were read in also wrote the deposits and the
  // services: an answer stamped with its time is that capture's.
  const capture =
    snapshot !== null && typeof spends?.captured_at === "string"
      ? { block: spendBlock as number, at: spends.captured_at, snapshot }
      : null;

  // The gamma deposits open at that capture, whole.
  const deposits = capture && (await api("/api/v1/gamma/deposits"));
  const servedDeposits = Array.isArray(deposits?.deposits)
    ? (deposits!.deposits as Row[])
    : [];
  if (
    capture &&
    capture.snapshot.deposits &&
    deposits?.captured_at === capture.at &&
    servedDeposits.length < DEPOSITS_CAP
  ) {
    const key = (...parts: unknown[]) => parts.join(":");
    const served = servedDeposits
      .filter((row) => row.closed_at == null)
      .map((row) =>
        key(row.netuid, row.hotkey, row.coldkey, row.balance, row.daily_cap),
      )
      .sort();
    const chain = capture.snapshot.deposits
      .map((row) =>
        key(row.netuid, row.hotkey, row.coldkey, row.balance, row.dailyCap),
      )
      .sort();
    if (served.join() !== chain.join())
      reasons.push(
        `deposits at ${capture.block}: served ${served.length} open, chain ${chain.length}`,
      );
    summary.deposits += served.length;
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
      // The Gamma, balancer and alpha-asset answers read the same pool
      // samples: one stamped with this sample's time is this sample.
      const at = `subnet ${netuid} at ${latest.block_number}`;
      const sampled = (answer: Row | null | undefined) =>
        answer && answer.captured_at === latest.observed_at ? answer : null;
      const gammaAnswer = await api(`/api/v1/subnets/${netuid}/gamma`);
      const gamma = sampled(gammaAnswer?.gamma as Row | null);
      const subnetGamma =
        capture && latest.block_number === capture.block
          ? capture.snapshot.subnets?.find((row) => row.netuid === netuid)
          : undefined;
      if (gamma && subnetGamma)
        summary.gamma_values += compareFields(
          `${at} gamma`,
          GAMMA_FIELDS,
          gamma,
          subnetGamma,
        );
      const swapAnswer = await api(`/api/v1/subnets/${netuid}/swap`);
      const swap = sampled(swapAnswer?.swap as Row | null);
      if (swap && chain)
        summary.swap_values += compareFields(
          `${at} swap`,
          SWAP_FIELDS,
          swap,
          chain,
        );
      const accounting = await api(`/api/v1/subnets/${netuid}/alpha-assets`);
      const assets = sampled(accounting?.alpha_assets as Row | null);
      if (assets && chain)
        summary.alpha_asset_values += compareFields(
          `${at} alpha assets`,
          ALPHA_ASSET_FIELDS,
          assets,
          chain,
        );
    }
    // The subnet's services as the spend capture listed them.
    const services =
      capture && (await api(`/api/v1/subnets/${netuid}/services`));
    if (
      capture &&
      capture.snapshot.services &&
      services?.captured_at === capture.at
    ) {
      const served = ((services.services as Row[] | undefined) ?? [])
        .map((row) => `${row.hotkey} ${row.service_url}`)
        .sort();
      const chain = capture.snapshot.services
        .filter((row) => row.netuid === netuid)
        .map((row) => `${row.hotkey} ${row.url}`)
        .sort();
      if (served.join() !== chain.join())
        reasons.push(
          `subnet ${netuid} services at ${capture.block}: served ${served.length}, chain ${chain.length}`,
        );
      summary.service_subnets += 1;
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

  // The oracle's newest feed against TaoUsdPrice at the block it was fed.
  const taoUsd = await api("/api/v1/network/tao-usd");
  const oracle = taoUsd?.oracle as Row | null | undefined;
  if (oracle && typeof oracle.block_number === "number") {
    const fed = oracle.block_number;
    const read = await rpc("state_queryStorageAt", [
      [TAO_USD_PRICE_KEY],
      await hashAt(fed),
    ]);
    const changes = read as { changes?: [string, string | null][] }[] | null;
    const value = changes?.[0]?.changes?.[0]?.[1] ?? null;
    const chain = value === null ? null : decodeTaoUsdPrice(value);
    if (chain === null || chain.fedAt !== fed)
      reasons.push(
        `oracle at ${fed}: TaoUsdPrice was not fed at that block (fed at ${String(chain?.fedAt ?? null)})`,
      );
    else
      compare(`oracle price_raw at ${fed}`, oracle.price_raw, chain.accepted);
    summary.oracle_feeds += 1;
  }

  // The stake-flow leaderboard's rollup against its own parts: the subnet
  // counts, the net and gross flows, the distribution over every subnet, and
  // the sums of a leaderboard that lists every subnet.
  const flow = await api("/api/v1/chain/stake-flow?limit=100");
  const rollup = flow?.network as Row | null | undefined;
  if (rollup) {
    const listed = Array.isArray(flow!.subnets) ? (flow!.subnets as Row[]) : [];
    const spread = flow!.net_flow_distribution as Row | null | undefined;
    const value = (row: Row, field: string) => Number(row[field]);
    const sum = (field: string) =>
      listed.reduce((total, row) => total + value(row, field), 0);
    const count = (direction: string) =>
      listed.filter((row) => row.direction === direction).length;
    const subnets = Number(flow!.subnet_count);
    const expected: [string, number, number][] = [
      [
        "gaining + losing + flat",
        value(rollup, "gaining") +
          value(rollup, "losing") +
          value(rollup, "flat"),
        subnets,
      ],
      [
        "net_flow_tao",
        value(rollup, "net_flow_tao"),
        value(rollup, "total_staked_tao") - value(rollup, "total_unstaked_tao"),
      ],
      [
        "gross_flow_tao",
        value(rollup, "gross_flow_tao"),
        value(rollup, "total_staked_tao") + value(rollup, "total_unstaked_tao"),
      ],
    ];
    if (spread)
      expected.push(
        ["net_flow_distribution count", value(spread, "count"), subnets],
        [
          "net_flow_distribution mean x count",
          value(spread, "mean") * subnets,
          value(rollup, "net_flow_tao"),
        ],
      );
    // A leaderboard page holding every subnet sums to the rollup.
    if (listed.length === subnets)
      for (const field of [
        "total_staked_tao",
        "total_unstaked_tao",
        "net_flow_tao",
        "gross_flow_tao",
        "stake_events",
        "unstake_events",
      ])
        expected.push([field, value(rollup, field), sum(field)]);
    if (listed.length === subnets)
      expected.push(
        ["gaining", value(rollup, "gaining"), count("inflow")],
        ["losing", value(rollup, "losing"), count("outflow")],
        ["flat", value(rollup, "flat"), count("balanced")],
      );
    for (const [what, served, parts] of expected) {
      // Each figure is rounded to 1e-9 TAO where it is rendered, so the
      // parts may differ from the whole by that rounding, scaled by how
      // many parts there are, and by nothing more.
      const tolerance = 2 * STAKE_FLOW_ROUNDING_TAO * (subnets + 1);
      if (!(Math.abs(served - parts) <= tolerance))
        reasons.push(
          `stake-flow ${what}: served ${served}, its parts give ${parts}`,
        );
      summary.stake_flow_values += 1;
    }
  }

  return { summary, reasons };
}
