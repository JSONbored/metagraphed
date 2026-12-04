// One storage read pinned to the finalized head (#13609).
//
// An unpinned `state_getStorage` answers at whatever block the endpoint's best
// head is, so a value that moves every block (Burn) or with every registration
// (RAORecycledForRegistration) cannot be attributed to a block, and a reader
// comparing it against the chain cannot tell a wrong value from a newer one.
// This takes `chain_getFinalizedHead`, that block's header for its number, and
// the storage at that hash, under one deadline, and returns the three together.
// A pin that cannot be established returns null, so a caller serves null rather
// than an unattributed value.

import { chainRpcResult } from "./chain-rpc.ts";

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

/** A header's block number: a "0x"-prefixed hex string, as Substrate's
 * `chain_getHeader` returns it, or null for anything else. */
function headerNumber(header: unknown): number | null {
  const number =
    header && typeof header === "object"
      ? (header as { number?: unknown }).number
      : null;
  if (typeof number !== "string" || !/^0x[0-9a-fA-F]{1,13}$/.test(number))
    return null;
  return Number.parseInt(number.slice(2), 16);
}

export interface FinalizedStorage {
  /** The storage call's decoded result: the SCALE hex, or null when unset. */
  raw: unknown;
  blockNumber: number;
  blockHash: string;
}

/**
 * Read `storageKey` at the finalized head. Null when the head, its header or
 * the storage call fails or answers malformed; throws only what `fetch` throws
 * (a network failure or the deadline), which callers already catch.
 */
export async function readAtFinalizedHead(
  url: string,
  storageKey: string,
  timeoutMs: number,
): Promise<FinalizedStorage | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  // `undefined` for a non-ok call; the decoded result otherwise.
  const call = async (method: string, params: unknown[]) => {
    const rpcResp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return rpcResp.ok ? chainRpcResult(await rpcResp.json()) : undefined;
  };
  const blockHash = await call("chain_getFinalizedHead", []);
  if (typeof blockHash !== "string" || !BLOCK_HASH.test(blockHash)) return null;
  const blockNumber = headerNumber(await call("chain_getHeader", [blockHash]));
  if (blockNumber === null) return null;
  const raw = await call("state_getStorage", [storageKey, blockHash]);
  return raw === undefined ? null : { raw, blockNumber, blockHash };
}
