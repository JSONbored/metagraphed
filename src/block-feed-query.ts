// The block feed's query and its input guards. The feed reads the chain core
// alone (src/blocks-cold-tier.ts); a value it cannot read faithfully declines.
import { safeBlockNumber, safeSs58Literal } from "./history-readers.ts";
import { offsetBeyondEmulationCap } from "./cold-tier-offset.ts";

export {
  OFFSET_EMULATION_CAP,
  currentOffsetCapDeclineGeneration,
  offsetBeyondEmulationCap,
} from "./cold-tier-offset.ts";

export interface BlockFeedQuery {
  limit: number;
  offset: number;
  /** Opaque versioned height token; deployed observation tokens remain valid. */
  cursor?: unknown;
  author?: string | null;
  specVersion?: number | null;
  blockStart?: number | null;
  blockEnd?: number | null;
  from?: unknown;
  to?: unknown;
  minExtrinsics?: number | null;
  minEvents?: number | null;
  /** INTERNAL continuation for the seam stitch (src/blocks-cold-tier.ts):
   * strictly-below-this-block, applied on top of whatever public cursor the
   * caller sent. Distinct from `cursor` because the stitch needs an exclusive
   * block ceiling, not a public token. */
  ceilingBlock?: number | null;
}

/** Preserve the public SS58 author guard before building D1 predicates. */
export function safeAuthorLiteral(value: unknown): string | null {
  // Delegates to the shared SS58 guard so block authors and extrinsic signers
  // cannot drift apart into two subtly different notions of a valid address.
  return safeSs58Literal(value);
}

/**
 * Whether every filter and paging value of a block-feed query is one the
 * feed can express: a value it cannot read faithfully declines the page
 * rather than being dropped, which would widen the answer.
 */
export function blockFeedQueryIsExpressible(query: BlockFeedQuery): boolean {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return false;
  // Refuse rather than mis-serve: see OFFSET_EMULATION_CAP.
  if (offsetBeyondEmulationCap(offset)) return false;
  // An author filter we cannot express safely must not silently widen the
  // result to every author.
  if (query.author != null && safeAuthorLiteral(query.author) === null)
    return false;
  return [
    query.specVersion,
    query.blockStart,
    query.blockEnd,
    query.from,
    query.to,
    query.minExtrinsics,
    query.minEvents,
    query.ceilingBlock,
  ].every((value) => value == null || safeBlockNumber(value) !== null);
}

