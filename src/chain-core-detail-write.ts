// The chain-detail lane's one store: the chain core (ADR 0029 phase 1).
//
// Both of the lane's writers -- the HTTP sync and the sync-batches queue
// consumer -- land a batch here. The chain core writes a batch's four families
// (blocks, extrinsics, chain events, account events) in one transaction and
// moves their coverage together, so a block it holds is held whole. A failed
// write is the pass's failure, reported in-band: the producer advances its
// resume head only on ok, so it re-sends the batch instead of leaving a hole.
import type {
  ChainCoreRows,
  ChainCoreStore,
  ChainCoreWriteOutcome,
} from "./chain-core-pg.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import type { LaneHealthDb } from "./lane-health.ts";
import { recordNeonWriteVerdict } from "./neon-write.ts";

/** The network the chain-detail lane reads (its producer's archive), as the
 * chain core names it. The projection lanes run for exactly this chain
 * (INGESTED_CHAIN_NETWORKS in src/chain-network.ts). */
export const CHAIN_DETAIL_NETWORK = "finney";

/** The lane this writer files its `lane_health` verdict under. */
export const CHAIN_DETAIL_LANE = "chain-detail";

export type ChainDetailWrite =
  { ok: true; outcome: ChainCoreWriteOutcome } | { ok: false; reason: string };

export interface ChainDetailWriteDeps {
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
}

/** Whether this deployment binds the chain core the lane writes. */
export function chainCoreStore(env: unknown): ChainCoreStore | null {
  return (
    (env as { CHAIN_CORE_STORE?: ChainCoreStore } | null)?.CHAIN_CORE_STORE ??
    null
  );
}

/** Write one chain-detail batch to the chain core. Never throws: the outcome,
 * and its lane verdict, say whether the batch is durable. */
export async function writeChainDetail(
  env: unknown,
  rows: ChainCoreRows,
  deps: ChainDetailWriteDeps = {},
): Promise<ChainDetailWrite> {
  const store = chainCoreStore(env);
  let result: ChainDetailWrite;
  if (!store) result = { ok: false, reason: "chain core unbound" };
  else
    try {
      const outcome = await store.write(CHAIN_DETAIL_NETWORK, rows);
      console.log(
        JSON.stringify({ event: "chain-core-write", ok: true, ...outcome }),
      );
      result = { ok: true, outcome };
    } catch (err) {
      const reason = String(err instanceof Error ? err.message : err).slice(
        0,
        300,
      );
      console.error(
        JSON.stringify({ event: "chain-core-write", ok: false, reason }),
      );
      result = { ok: false, reason };
    }
  await recordNeonWriteVerdict(
    laneHealthStore(env, deps.laneHealthDb),
    CHAIN_DETAIL_LANE,
    result.ok
      ? {
          ok: true,
          rows:
            result.outcome.blocks +
            result.outcome.extrinsics +
            result.outcome.events +
            result.outcome.accountEvents,
          statements: 1,
        }
      : { ok: false, rows: 0, statements: 0, reason: result.reason },
    (deps.now ?? Date.now)(),
  );
  return result;
}
