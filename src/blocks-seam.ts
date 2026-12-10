import { safeBlockNumber } from "./history-readers.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  resolveDecodeWatermark,
  type DecodeWatermarkDeps,
} from "./decode-watermark.ts";
import {
  CHAIN_CORE_DETAIL,
  chainCoreNetwork,
  chainViewsStore,
} from "./chain-core-read.ts";

/** Floor for the seam, overridable per environment. NOT the seam itself any
 * more: see `resolveBlocksSeam`. */
export const BLOCKS_SEAM_ENV = "ICEBERG_BLOCKS_MAX";

/** Original contiguous export ceiling (#9161), kept as a fallback floor. */
export const DEFAULT_BLOCKS_SEAM = 8_759_336;

/** The one binding this module still reads directly, independent of the full
 * Env shape so the module stays testable with a plain object. The store behind
 * the SQL comes from readStore now (#10148), not from a binding read here. */
interface ColdTierBindings {
  ICEBERG_BLOCKS_MAX?: unknown;
}

function bindings(env: unknown): ColdTierBindings {
  return (env ?? {}) as ColdTierBindings;
}

/** The configured floor: the env override when it parses, else the constant. */
export function blocksSeamFloor(env: unknown): number {
  const parsed = safeBlockNumber(bindings(env)[BLOCKS_SEAM_ENV]);
  return parsed ?? DEFAULT_BLOCKS_SEAM;
}

/** The archive's strict seam: the decoded height, never below the configured
 * floor. Off mainnet there is no other source, so the seam is 0. */
export async function resolveBlocksSeam(
  env: unknown,
  deps: DecodeWatermarkDeps = {},
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<number> {
  // Off mainnet the seam is not a boundary between two sources -- there is only
  // one. `blocks_head` and the whole hot tier are written by the mainnet
  // firehose poller and carry no network column, so a non-mainnet request has
  // no hot rows to reach and every block must come from the lakehouse. Zero
  // says exactly that: nothing is above the seam.
  if (network !== DEFAULT_CHAIN_NETWORK) return 0;
  const floor = blocksSeamFloor(env);
  const watermark = await resolveDecodeWatermark(env, deps, network);
  return Math.max(floor, watermark?.decodedThrough ?? floor);
}

/** The block range every chain-core detail family holds whole
 * (chain.coverage), or null when no chain core is bound or none holds a whole
 * window yet. */
async function chainCoreWindow(
  env: unknown,
  network: ChainNetworkId,
): Promise<{ floor: number; head: number | null } | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  const [row] = await store.query<{ floor?: unknown; head?: unknown }>(
    CHAIN_CORE_DETAIL.coverage,
    [core, core],
  );
  const floor = safeBlockNumber(row?.floor);
  return floor === null ? null : { floor, head: safeBlockNumber(row?.head) };
}

/**
 * The seam a READ routes on (ADR 0029 phase 1b, ADR 0033): the chain core
 * answers every block it holds whole, and the archive only what lies below
 * the core's floor -- `min(resolveBlocksSeam, floor - 1)` whenever the core
 * reports a window reaching the archive's seam, so as the backfill walks down
 * to genesis the archive's share shrinks to nothing (the seam reaches -1 at a
 * floor of 0).
 *
 * The seam used to drop to the core's floor only when the archive could not
 * answer, so a height both held went to the archive: block 9,450,123 took
 * 6.4 s and 59 archive reads where the chain core answers the same block in
 * under half a second (measured 2026-11-30).
 *
 * A core whose head is below the archive's seam (its follower stalled) leaves
 * the seam where it was, so the blocks between are not routed to a store that
 * lacks them, and a core that cannot say what it holds leaves the archive's
 * seam standing: an unreadable window is never a reason to route a height
 * into a gap.
 *
 * `through` is the highest height the read can reach, when it is bounded. At
 * or below the configured floor the strict seam is known to be at least that
 * floor (`resolveBlocksSeam`), so only the core's window can move the
 * routing, and the watermark is not read.
 *
 * READS ONLY: nothing prunes by this seam.
 */
export async function resolveReadBlocksSeam(
  env: unknown,
  deps: DecodeWatermarkDeps = {},
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
  through: number | null = null,
): Promise<number> {
  return resolveSeam(env, deps, network, through, true);
}

/**
 * The ARCHIVE's own seam, for a read the chain core cannot answer: a filter
 * the core holds no column for (a block's author), or a core read that
 * failed. The strict seam -- what every read routed on before the core took
 * the blocks it holds whole.
 */
export async function resolveArchiveBlocksSeam(
  env: unknown,
  deps: DecodeWatermarkDeps = {},
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
  through: number | null = null,
): Promise<number> {
  return resolveSeam(env, deps, network, through, false);
}

async function resolveSeam(
  env: unknown,
  deps: DecodeWatermarkDeps,
  network: ChainNetworkId,
  through: number | null,
  coreFirst: boolean,
): Promise<number> {
  // Off mainnet there is one source and the seam is 0 (resolveBlocksSeam).
  if (network !== DEFAULT_CHAIN_NETWORK)
    return resolveBlocksSeam(env, deps, network);
  // Read beside the archive's seam, and never rejected: a failed read is no
  // window at all.
  const reading = chainCoreWindow(env, network).catch(() => null);
  const below = async (seam: number) => {
    const window = coreFirst ? await reading : null;
    return window && window.head !== null && window.head >= seam
      ? Math.min(seam, window.floor - 1)
      : seam;
  };
  const configured = blocksSeamFloor(env);
  if (through !== null && through <= configured) return below(configured);
  return below(await resolveBlocksSeam(env, deps, network));
}
