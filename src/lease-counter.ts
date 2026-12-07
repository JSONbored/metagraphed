// The chain's subnet-lease counter, read on its own so the readers that need
// only this one value (the lease-history absence proof in the chain-events
// tier) do not import the chain RPC client and its admission control, which
// data-api's bundle boundary keeps out of that Worker.
import { type ChainNetworkId, rpcUrlForNetwork } from "./chain-network.ts";
import { bytesToHex, storageMapPrefix } from "./twox-storage-key.ts";

export const LEASE_COUNTER_RPC_TIMEOUT_MS = 5000;

/**
 * `SubtensorModule.NextSubnetLeaseId`: how many subnet leases have ever been
 * opened. A ValueQuery with ConstU32<0>, so an absent key is 0, and the counter
 * only rises, so 0 at the head proves no lease was ever created. null when the
 * read failed or answered something that is not a u32.
 */
export async function readNextSubnetLeaseId(
  network?: ChainNetworkId,
  timeoutMs = LEASE_COUNTER_RPC_TIMEOUT_MS,
): Promise<number | null> {
  let body: unknown;
  try {
    const response = await fetch(rpcUrlForNetwork(network), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "state_getStorage",
        params: [
          bytesToHex(storageMapPrefix("SubtensorModule", "NextSubnetLeaseId")),
        ],
      }),
    });
    if (!response.ok) return null;
    body = await response.json();
  } catch {
    return null;
  }
  return leaseCounterFromRpc(body);
}

/** Decode a `state_getStorage` answer for the counter; null when it is not one. */
export function leaseCounterFromRpc(body: unknown): number | null {
  if (body === null || typeof body !== "object" || !("result" in body)) {
    return null;
  }
  if ("error" in body && body.error != null) return null;
  const result = body.result;
  if (result === null) return 0;
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(result)) {
    return null;
  }
  const bytes = result.slice(2);
  let value = 0;
  for (let i = 3; i >= 0; i -= 1) {
    value = value * 256 + parseInt(bytes.slice(i * 2, i * 2 + 2), 16);
  }
  return value;
}
