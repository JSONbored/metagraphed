// The seam of GET and POST /api/v1/internal/chain-blobs-sync, as
// src/runtime-metadata-receiver.ts: the native process binds the receiver
// (src/chain-blobs-sync.ts) and the data role's bundle carries this lookup.
import { recordOrNull } from "./read-store.ts";

export const CHAIN_BLOBS_SYNC_PATH = "/api/v1/internal/chain-blobs-sync";

export interface ChainBlobReceiver {
  receive(
    request: Request,
    env: unknown,
    deps: { onError?: (error: unknown) => Promise<unknown> },
  ): Promise<Response>;
}

/** The bound receiver's answer, or 503 where this process binds none. */
export async function receiveChainBlobs(
  request: Request,
  env: unknown,
  deps: { onError?: (error: unknown) => Promise<unknown> },
): Promise<Response> {
  const bound = recordOrNull(env)?.CHAIN_BLOB_RECEIVER;
  if (typeof recordOrNull(bound)?.receive !== "function")
    return Response.json(
      { error: "chain blob sync is not provisioned" },
      { status: 503 },
    );
  return (bound as ChainBlobReceiver).receive(request, env, deps);
}
