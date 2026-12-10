// One block's header row from the chain core, which keeps every finalized
// block from genesis (ADR 0033), with the heights either side of it that the
// core holds for the block page's navigation.
import {
  CHAIN_CORE_BLOCK_BY_HASH,
  CHAIN_CORE_BLOCK_BY_HEIGHT,
  CHAIN_CORE_BLOCK_NEIGHBOURS,
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { recordOrNull } from "./read-store.ts";

export interface ChainCoreBlock {
  row: Record<string, unknown>;
  neighbours: { prev?: number; next?: number };
}

/**
 * The block a height or a lower-case `0x` hash names. `undefined` when no
 * chain core holds this network, `null` when the core holds no such block
 * (a hash shorter than a block hash names none), and a failed read throws, so
 * a caller never reads a failure as absence.
 */
export async function readChainCoreBlock(
  env: unknown,
  network: ChainNetworkId,
  ref: number | string,
): Promise<ChainCoreBlock | null | undefined> {
  const core = network === DEFAULT_CHAIN_NETWORK ? chainViewsStore(env) : null;
  if (!core) return undefined;
  const id = chainCoreNetwork(network);
  if (typeof ref === "string" && !/^0x[0-9a-f]{64}$/.test(ref)) return null;
  // A hash resolves through the base table's own index: the view renders
  // the hash as text, which no index of it can answer.
  const rows =
    typeof ref === "number"
      ? await core.query(CHAIN_CORE_BLOCK_BY_HEIGHT, [id, ref])
      : await core.query(CHAIN_CORE_BLOCK_BY_HASH, [id, id, ref.slice(2)]);
  const row = recordOrNull(rows[0]);
  if (!row) return null;
  return { row, neighbours: await neighbours(core, id, row.block_number) };
}

/** A failed neighbour read leaves them unknown rather than failing the block. */
async function neighbours(
  core: ChainViewsStore,
  id: string,
  height: unknown,
): Promise<{ prev?: number; next?: number }> {
  const n = safeBlockNumber(height);
  if (n === null) return {};
  try {
    const held = new Set(
      (
        await core.query<{ block_number: unknown }>(
          CHAIN_CORE_BLOCK_NEIGHBOURS,
          [id, n - 1, n + 1],
        )
      ).map((row) => safeBlockNumber(row.block_number)),
    );
    return {
      ...(held.has(n - 1) ? { prev: n - 1 } : {}),
      ...(held.has(n + 1) ? { next: n + 1 } : {}),
    };
  } catch {
    return {};
  }
}
