// Legacy idle-stake routes (#6789). The neurons read supplies the metagraph
// voting weight as stake_tao. Retain the published *_alpha names for wire
// compatibility. Weighted Root stake can recur across subnet memberships.
import { raoBigToTao, toRaoBig } from "./lib/rao.ts";
import { captureStamp } from "./lib/capture-stamp.ts";

type Row = Record<string, unknown>;

// Sums run in rao-integer BigInt space, not float space -- see src/lib/rao.ts
// for why, and for the overflow guard that lived in only one of the nine copies
// this used to be.

// The rows share one cron capture, but don't assume an order -- take the
// newest captured_at, parsed by the shared stamp helpers (#10948; the
// "byte-for-byte copy" this comment used to license had, of course, drifted).
function newestCapturedAt(rows: Row[]): string | null {
  let newest: { ms: number; value: string } | null = null;
  for (const row of rows) {
    const stamp = captureStamp(row?.captured_at);
    if (stamp && (newest == null || stamp.ms > newest.ms)) newest = stamp;
  }
  return newest?.value ?? null;
}

// A zero dividends score identifies a UID in this snapshot. It cannot
// establish why the score is zero or how much any delegator received.
function isIdle(row: Row | null | undefined): boolean {
  // Check for missing observations before coercion since Number(null) is
  // zero. PostgreSQL NUMERIC can return a measured zero as the string "0".
  if (row?.dividends == null) return false;
  return Number(row.dividends) === 0;
}

// One subnet's idle-stake scorecard. Null-safe: an empty/cold neurons tier
// yields a schema-stable zero (never throws), matching the sibling live
// tiers (concentration, performance).
export function buildSubnetIdleStake(
  rows: Row[] | null | undefined,
  netuid: unknown,
): Row {
  const list = Array.isArray(rows) ? rows : [];
  let idleStakeRao = 0n;
  let idleNeuronCount = 0;
  for (const row of list) {
    if (!isIdle(row)) continue;
    idleNeuronCount += 1;
    idleStakeRao += toRaoBig(row?.stake_tao);
  }
  return {
    schema_version: 1,
    netuid,
    captured_at: newestCapturedAt(list),
    neuron_count: list.length,
    idle_neuron_count: idleNeuronCount,
    idle_stake_alpha: Math.round(raoBigToTao(idleStakeRao) * 1e9) / 1e9,
  };
}

// Network-wide rollup: every subnet's own idle-stake scorecard, ranked by
// idle_stake_alpha descending, plus the network total -- mirrors src/chain-
// alpha-volume.ts's own per-subnet-groupby-then-rollup shape over src/
// alpha-volume.ts's per-subnet scorecard.
export function buildChainIdleStake(rows: Row[] | null | undefined): Row {
  const list = Array.isArray(rows) ? rows : [];
  const bySubnet = new Map<
    number,
    { neuronCount: number; idleNeuronCount: number; idleStakeRao: bigint }
  >();
  for (const row of list) {
    const netuid = Number(row?.netuid);
    if (!Number.isInteger(netuid)) continue;
    let entry = bySubnet.get(netuid);
    if (!entry) {
      entry = { neuronCount: 0, idleNeuronCount: 0, idleStakeRao: 0n };
      bySubnet.set(netuid, entry);
    }
    entry.neuronCount += 1;
    if (isIdle(row)) {
      entry.idleNeuronCount += 1;
      entry.idleStakeRao += toRaoBig(row?.stake_tao);
    }
  }
  let totalIdleStakeRao = 0n;
  const subnets = [...bySubnet.entries()]
    .map(([netuid, entry]) => {
      totalIdleStakeRao += entry.idleStakeRao;
      return {
        netuid,
        neuron_count: entry.neuronCount,
        idle_neuron_count: entry.idleNeuronCount,
        idle_stake_alpha:
          Math.round(raoBigToTao(entry.idleStakeRao) * 1e9) / 1e9,
      };
    })
    .sort(
      (a, b) => b.idle_stake_alpha - a.idle_stake_alpha || a.netuid - b.netuid,
    );
  return {
    schema_version: 1,
    captured_at: newestCapturedAt(list),
    subnet_count: subnets.length,
    total_idle_stake_alpha:
      Math.round(raoBigToTao(totalIdleStakeRao) * 1e9) / 1e9,
    subnets,
  };
}
