// The weights projections' windows from the chain core's WeightsSet spans
// (migration 0092).
//
// /chain/weights and /chain/weights/setters count a window's WeightsSet events
// per (subnet, uid). Read through the lanes' derived account_events table
// (src/chain-core-projection.ts) that is every event of the window, each
// WeightsSet's arguments parsed for its subnet and uid: over a 7-day window
// the three statements ran into the 30 s statement timeout on every tick.
// chain.weight_set_spans keeps the same count per 1,000-block span, so a
// window is its whole spans plus the blocks below the first whole one (at most
// 999), read from the events with the same parse.
//
// THE SAME ANSWER, NOT A NEAR ONE. Each statement returns the columns, names
// and SQL types the lanes' statements return (sum of counts is numeric, counts
// and times are bigint), so a card computed here is byte for byte the card the
// rows give: tests/chain-core-weight-sets.test.ts holds both against one
// fixture. The window starts at the first block produced at or after its
// cutoff, the bound the lanes' reader already puts on their statements; a
// pair's first and last reading are its first and last block's times (block
// times only rise).
//
// The spans answer only where they are whole: the chain core holds the
// window's events (chain.coverage), and the writer's fill has folded the rows
// held before the spans existed. Otherwise these return null and the lane
// reads the rows as before.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import {
  IDENTITY_POPULATION_BOUND,
  ROLLUP_POPULATION_CAP,
  type ChainEventIdentityRollup,
  type ChainEventRollup,
  type ChainEventRollupOutcome,
  type ChainEventRollupSpec,
} from "./chain-event-rollup-cold-tier.ts";

/** Blocks per row of chain.weight_set_spans (migration 0092). */
export const CHAIN_CORE_WEIGHT_SPAN = 1000;

type Row = Record<string, unknown>;

/** (network x4, cutoff ms, network): the events family's floor, whether the
 * fill and 0113's refill are done, the window's first block (as the lanes'
 * reader computes it) and the WeightsSet kind. */
const WINDOW_SQL =
  "SELECT (SELECT complete_from FROM chain.coverage WHERE network_id = ? AND family = 'events') AS floor, " +
  "NOT EXISTS (SELECT FROM chain.weight_set_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) " +
  "AND NOT EXISTS (SELECT FROM chain.weight_set_refill r WHERE r.network_id = ? " +
  "AND r.pending_through >= r.first_block) AS keyed, " +
  "COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at >= to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT COALESCE(max(block_number) + 1, 0) FROM chain.blocks WHERE network_id = ?)) AS first_block, " +
  "chain.weight_set_kind() AS kind";

/** (network, first whole span, network, first block, first whole span's first
 * block, kind, network, network): every (subnet, uid) the window holds, its
 * count and its first and last reading. A pair with no subnet is no neuron
 * (a uid is one only within its subnet), so it is in no total either. */
const PAIRS_SQL =
  "WITH pairs AS (SELECT netuid, uid, sum(n)::bigint AS n, min(first_block) AS first_block, " +
  "max(last_block) AS last_block FROM (" +
  "SELECT s.netuid, s.uid, s.events::bigint AS n, s.first_block, s.last_block " +
  "FROM chain.weight_set_spans s WHERE s.network_id = ? AND s.span >= ? " +
  "UNION ALL SELECT chain.weight_set_netuid(e.args), chain.weight_set_position(e.args, 1), " +
  "count(*), min(e.block_number), max(e.block_number) FROM chain.events e " +
  "WHERE e.network_id = ? AND e.block_number >= ? AND e.block_number < ? AND e.kind = ? " +
  "GROUP BY 1, 2) p WHERE netuid IS NOT NULL GROUP BY netuid, uid), " +
  "timed AS (SELECT p.netuid, p.uid, p.n, p.last_block, " +
  "chain.epoch_ms(COALESCE(f.produced_at, f.observed_at)) AS first_at, " +
  "chain.epoch_ms(COALESCE(l.produced_at, l.observed_at)) AS last_at FROM pairs p " +
  "JOIN chain.blocks f ON f.network_id = ? AND f.block_number = p.first_block " +
  "JOIN chain.blocks l ON l.network_id = ? AND l.block_number = p.last_block) ";

/** The per-subnet rows and the network block, as the subnet rollup's three
 * statements return them. */
const SUBNETS_SQL =
  PAIRS_SQL +
  "SELECT 'subnet' AS part, netuid, sum(n) AS weight_sets, count(*) AS distinct_setters, " +
  "max(last_at) AS newest_observed, NULL::bigint AS subnet_count FROM timed " +
  "WHERE netuid IS NOT NULL GROUP BY netuid " +
  "UNION ALL SELECT 'network', NULL, NULL, count(*), max(last_at), count(DISTINCT netuid) FROM timed";

/** (... PAIRS_SQL's, limit): the most active pairs, ranked, and the totals,
 * as the identity rollup's statements return them, each pair with the block
 * of its last set, which resolves the UID's holder then (the lane's hotkey,
 * src/db/state-uid-hotkeys.ts). */
const SETTERS_SQL =
  PAIRS_SQL +
  "SELECT 'pair' AS part, netuid, uid, n AS weight_sets, first_at AS first_set, last_at AS last_set, " +
  "NULL::bigint AS newest_observed, NULL::bigint AS distinct_setters, rank, last_block FROM (" +
  "SELECT *, row_number() OVER (ORDER BY n DESC, netuid, uid) AS rank FROM timed " +
  "ORDER BY n DESC, netuid, uid LIMIT ?) top " +
  "UNION ALL SELECT 'total', NULL, NULL, sum(n)::bigint, NULL, NULL, max(last_at), count(*), NULL, NULL FROM timed";

/** Whether a spec is the one the spans hold: WeightsSet, per (subnet, uid). */
function isWeightSets(spec: ChainEventRollupSpec): boolean {
  return spec.eventKind === "WeightsSet" && spec.distinctColumn === "uid";
}

/** A non-negative integer the driver returned (a number, a bigint, or a
 * bigint's digits), or null: an absent value is never read as zero. */
const wholeNumber = (value: unknown): number | null => {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    typeof value !== "string"
  )
    return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/** The window's statement parameters, or null where the spans cannot answer
 * it whole. */
async function windowParams(
  store: ChainViewsStore,
  core: string,
  cutoff: number,
): Promise<unknown[] | null> {
  const [window] = await store.query<{
    floor?: unknown;
    keyed?: unknown;
    first_block?: unknown;
    kind?: unknown;
  }>(WINDOW_SQL, [core, core, core, core, cutoff, core]);
  const floor = wholeNumber(window?.floor);
  const first = wholeNumber(window?.first_block);
  if (floor === null || first === null || window?.keyed !== true) return null;
  if (first < floor) return null;
  const span = Math.ceil(first / CHAIN_CORE_WEIGHT_SPAN);
  const kind = window.kind === null ? null : wholeNumber(window.kind);
  return [
    core,
    span,
    core,
    first,
    span * CHAIN_CORE_WEIGHT_SPAN,
    kind,
    core,
    core,
  ];
}

/** The subnet rollup (loadChainEventRollup's answer) for one WeightsSet
 * window, or null where the spans cannot answer it. */
export async function loadChainCoreWeightRollup(
  env: unknown,
  network: ChainNetworkId,
  spec: ChainEventRollupSpec,
  cutoff: number,
): Promise<ChainEventRollupOutcome<ChainEventRollup> | null> {
  if (!isWeightSets(spec) || !Number.isSafeInteger(cutoff) || cutoff < 0)
    return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  try {
    const params = await windowParams(store, chainCoreNetwork(network), cutoff);
    if (!params) return null;
    const parts = await store.query<Row>(SUBNETS_SQL, params);
    const whole = parts.find((row) => row.part === "network");
    if (!whole) return null;
    const subnets = parts
      .filter((row) => row.part === "subnet")
      .sort(
        (a, b) =>
          Number(b.weight_sets) - Number(a.weight_sets) ||
          Number(a.netuid) - Number(b.netuid),
      )
      .slice(0, ROLLUP_POPULATION_CAP);
    if (subnets.length === 0) return { kind: "empty" };
    return {
      kind: "answer",
      rollup: {
        // Each subnet's own newest set rides with its counts, so the
        // per-subnet card read from the stored rows can say when its subnet
        // last set weights rather than when the network did.
        rows: subnets.map((row) => ({
          netuid: row.netuid,
          [spec.countField]: row.weight_sets,
          [spec.distinctField]: row.distinct_setters,
          last_observed: row.newest_observed,
        })),
        networkDistinct: {
          [spec.distinctField]: whole.distinct_setters,
          newest_observed: whole.newest_observed,
        },
        subnetCount: wholeNumber(whole.subnet_count),
      },
    };
  } catch {
    return null;
  }
}

/** The identity rollup (loadChainEventIdentityRollup's answer, every subnet)
 * for one WeightsSet window, or null where the spans cannot answer it. */
export async function loadChainCoreWeightIdentityRollup(
  env: unknown,
  network: ChainNetworkId,
  spec: ChainEventRollupSpec,
  cutoff: number,
  limit: number = ROLLUP_POPULATION_CAP,
): Promise<ChainEventRollupOutcome<ChainEventIdentityRollup> | null> {
  if (!isWeightSets(spec) || !Number.isSafeInteger(cutoff) || cutoff < 0)
    return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const cap =
    Number.isSafeInteger(limit) && limit > 0
      ? Math.min(limit, IDENTITY_POPULATION_BOUND)
      : 200;
  try {
    const params = await windowParams(store, chainCoreNetwork(network), cutoff);
    if (!params) return null;
    const parts = await store.query<Row>(SETTERS_SQL, [...params, cap]);
    const total = parts.find((row) => row.part === "total");
    if (!total) return null;
    const pairs = parts
      .filter((row) => row.part === "pair")
      .sort((a, b) => Number(a.rank) - Number(b.rank));
    if (pairs.length === 0) return { kind: "empty" };
    return {
      kind: "answer",
      rollup: {
        rows: pairs.map((row) => ({
          netuid: row.netuid,
          uid: row.uid,
          [spec.countField]: row.weight_sets,
          first_set: row.first_set,
          last_set: row.last_set,
          last_block: row.last_block,
        })),
        totals: {
          [spec.countField]: total.weight_sets,
          newest_observed: total.newest_observed,
          [spec.distinctField]: total.distinct_setters,
        },
      },
    };
  } catch {
    return null;
  }
}
