import { z } from "zod";
import type { ChainNetworkId } from "./chain-network.ts";
import type {
  RetainedBlockReadOptions,
  RetainedBlocksStore,
} from "./retained-blocks-store.ts";

export interface RetainedBlocksEnv {
  RETAINED_BLOCKS_NETWORKS?: string;
  RETAINED_BLOCKS_STORE?: RetainedBlocksStore;
}
const integer = z.number().int().nonnegative().safe();
const State = z.object({
  network: z.union([z.literal(0), z.literal(1)]),
  generation: z.string().regex(/^[0-9a-f]{64}$/),
  table_uuid: z.string().uuid(),
  snapshot: z.string().regex(/^[0-9]+$/),
  sequence: integer,
  generated_at: integer,
  source_rows: integer,
  source_files: integer.max(32768),
  coverage: z.string().nullable(),
});
export const RetainedBlockStateSchema = State.strict();
export function checkedRetainedBlockState(
  value: unknown,
  net: number,
  now: number,
) {
  const state = State.parse(value);
  if (
    state.network !== net ||
    state.generated_at > now ||
    now - state.generated_at > 7200000 ||
    state.source_files > state.source_rows ||
    (state.source_files === 0 && state.source_rows !== 0)
  )
    throw new Error("Retained block snapshot receipt is invalid");
  return state;
}

/** Census of the committed sources retained block reads use, from the
 * selected native store. No other store holds retained blocks. */
export async function readRetainedBlockCensus(
  env: RetainedBlocksEnv | null | undefined,
  network: ChainNetworkId = "mainnet",
  now = Date.now(),
): Promise<
  { lo: number | null; hi: number | null; n: number } | null | undefined
> {
  if (!env?.RETAINED_BLOCKS_NETWORKS?.split(",").includes(network))
    return undefined;
  if (!env.RETAINED_BLOCKS_STORE) return null;
  try {
    return await env.RETAINED_BLOCKS_STORE.census(network, now);
  } catch {
    return null;
  }
}

/** Resolve the exact decoded height in the same selected history the feed uses. */
export async function readRetainedBlockObservedAt(
  env: RetainedBlocksEnv | null | undefined,
  height: number,
  network: ChainNetworkId,
  now = Date.now(),
): Promise<string | null | undefined> {
  if (!env?.RETAINED_BLOCKS_NETWORKS?.split(",").includes(network))
    return undefined;
  if (!env.RETAINED_BLOCKS_STORE) return null;
  try {
    return await env.RETAINED_BLOCKS_STORE.observedAt(height, network, now);
  } catch {
    return null;
  }
}

/** `where` is constructed only by the existing block-feed input guards. */
export async function readRetainedBlockRows(
  env: RetainedBlocksEnv | null | undefined,
  where: readonly string[],
  count: number,
  network: ChainNetworkId = "mainnet",
  now = Date.now(),
  minimums: RetainedBlockReadOptions = {},
): Promise<Record<string, unknown>[] | null | undefined> {
  if (!env?.RETAINED_BLOCKS_NETWORKS?.split(",").includes(network))
    return undefined;
  if (!env.RETAINED_BLOCKS_STORE) return null;
  try {
    return await env.RETAINED_BLOCKS_STORE.rows(
      where,
      count,
      network,
      now,
      minimums,
    );
  } catch {
    return null;
  }
}
