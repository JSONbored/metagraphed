// The chain core's EVM receipt repair (migration 0150): the producer's way to
// post the receipts of transactions the core stored before it read them.
//
// A transaction's gas_used and logs_bloom are its receipt, which no event
// carries. The producer reads receipts as it posts a block, but the backfill
// wrote every block below 9,442,681 before it did, so those transactions
// serve both fields as null. The producer walks the held blocks that lack a
// receipt (GET .../chain-detail-sync/evm-receipts, newest first), reads
// Ethereum.CurrentReceipts at each, and posts them back (POST, the same
// path), a bounded batch a request, under the chain-detail sync token. The
// store fills a missing receipt and never rewrites a held one, and refuses a
// request that names a block or transaction other than the one it holds.
import type { ChainCoreStore } from "./chain-core-pg.ts";
import {
  CHAIN_CORE_HEADER_NETWORK,
  type HeaderRouteAnswer,
  parseHeadersPendingQuery,
} from "./chain-core-headers.ts";

/** The most blocks one request reads or repairs. */
export const CHAIN_CORE_RECEIPT_BATCH = 256;

/** The most transactions one repair takes: a block runs a handful. */
export const CHAIN_CORE_RECEIPT_ROWS = 20_000;

/** One held EVM transaction, in its block's event order. */
export interface ChainCoreEvmTransaction {
  event_index: number;
  transaction_hash: string;
}

/** A page of held blocks that lack a receipt, each with every EVM
 * transaction it holds, and where the next page starts. */
export interface ChainCoreReceiptsPending {
  blocks: {
    block_number: number;
    block_hash: string;
    transactions: ChainCoreEvmTransaction[];
  }[];
  /** The `below` of the next page, or null once no older block lacks one. */
  next: number | null;
}

/** One transaction's receipt as the producer posts it, under its block. */
export interface ChainCoreReceipt extends ChainCoreEvmTransaction {
  block_number: number;
  block_hash: string;
  gas_used: number;
  logs_bloom: string;
}

export interface ChainCoreReceiptRepair {
  /** Transactions whose receipt this request filled. */
  repaired: number;
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const LOGS_BLOOM = /^0x[0-9a-fA-F]{512}$/;

const refuse = (error: string, status = 400): HeaderRouteAnswer => ({
  body: { error },
  status,
});

const isIndex = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `{blocks: [{block_number, block_hash, evm_receipts: [{event_index,
 * transaction_hash, gas_used, logs_bloom}]}]}`, each field checked, or the
 * reason the whole body is refused. */
export function parseChainCoreReceipts(
  body: unknown,
): ChainCoreReceipt[] | string {
  const list = isObject(body) ? body.blocks : undefined;
  if (!Array.isArray(list) || list.length === 0)
    return "body must be {blocks:[...]} with at least one block";
  if (list.length > CHAIN_CORE_RECEIPT_BATCH)
    return `at most ${CHAIN_CORE_RECEIPT_BATCH} blocks per request`;
  const blocks = new Set<number>();
  const hashes = new Set<string>();
  const receipts: ChainCoreReceipt[] = [];
  for (const block of list as unknown[]) {
    if (!isObject(block)) return "blocks[] entries must be objects";
    const { block_number, block_hash, evm_receipts } = block;
    if (!isIndex(block_number)) return "block_number must be an index";
    if (typeof block_hash !== "string" || !HASH.test(block_hash))
      return "block_hash must be 0x + 64 hex";
    if (blocks.has(block_number)) return "a block is named twice";
    blocks.add(block_number);
    if (!Array.isArray(evm_receipts) || evm_receipts.length === 0)
      return "evm_receipts must be an array with at least one receipt";
    for (const raw of evm_receipts as unknown[]) {
      if (!isObject(raw)) return "evm_receipts[] entries must be objects";
      const { event_index, transaction_hash, gas_used, logs_bloom } = raw;
      if (!isIndex(event_index)) return "event_index must be an index";
      if (typeof transaction_hash !== "string" || !HASH.test(transaction_hash))
        return "transaction_hash must be 0x + 64 hex";
      if (!isIndex(gas_used)) return "gas_used must be a non-negative integer";
      if (typeof logs_bloom !== "string" || !LOGS_BLOOM.test(logs_bloom))
        return "logs_bloom must be 0x + 512 hex";
      const hash = transaction_hash.toLowerCase();
      if (hashes.has(hash)) return "a transaction is named twice";
      hashes.add(hash);
      receipts.push({
        block_number,
        block_hash: block_hash.toLowerCase(),
        event_index,
        transaction_hash: hash,
        gas_used,
        logs_bloom: logs_bloom.toLowerCase(),
      });
    }
  }
  if (receipts.length > CHAIN_CORE_RECEIPT_ROWS)
    return `at most ${CHAIN_CORE_RECEIPT_ROWS} receipts per request`;
  return receipts;
}

/** The store, when the deployment binds a chain core that repairs receipts. */
export function chainCoreReceiptStore(
  env: unknown,
): Required<Pick<ChainCoreStore, "receiptsPending" | "repairReceipts">> | null {
  const store = (env as { CHAIN_CORE_STORE?: ChainCoreStore } | null)
    ?.CHAIN_CORE_STORE;
  if (!store?.receiptsPending || !store.repairReceipts) return null;
  const { receiptsPending, repairReceipts } = store;
  return {
    receiptsPending: receiptsPending.bind(store),
    repairReceipts: repairReceipts.bind(store),
  };
}

/** GET: a page of held blocks that lack a receipt. */
export async function answerReceiptsPending(
  env: unknown,
  url: URL,
): Promise<HeaderRouteAnswer> {
  const store = chainCoreReceiptStore(env);
  if (!store) return refuse("no chain core bound for this route", 503);
  const query = parseHeadersPendingQuery(url);
  if (typeof query === "string") return refuse(query);
  if (query.limit > CHAIN_CORE_RECEIPT_BATCH)
    return refuse(`limit must be 1 to ${CHAIN_CORE_RECEIPT_BATCH}`);
  try {
    const page = await store.receiptsPending(
      CHAIN_CORE_HEADER_NETWORK,
      query.below,
      query.limit,
    );
    return { body: { ok: true, ...page }, status: 200 };
  } catch {
    return refuse("receipt page read failed", 503);
  }
}

/** POST: fill held transactions' missing receipts. A disagreement with what
 * the core holds is a 409 naming the block, and nothing of the request is
 * written. */
export async function answerReceiptsRepair(
  env: unknown,
  body: unknown,
): Promise<HeaderRouteAnswer> {
  const store = chainCoreReceiptStore(env);
  if (!store) return refuse("no chain core bound for this route", 503);
  const receipts = parseChainCoreReceipts(body);
  if (typeof receipts === "string") return refuse(receipts);
  try {
    const outcome = await store.repairReceipts(
      CHAIN_CORE_HEADER_NETWORK,
      receipts,
    );
    return { body: { ok: true, ...outcome }, status: 200 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^block \d+ /.test(message)) return refuse(message, 409);
    return refuse("receipt repair failed", 503);
  }
}
