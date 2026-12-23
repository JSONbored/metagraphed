// The seam of GET and POST /api/v1/internal/runtime-metadata-sync. Receiving a
// runtime means decoding it whole and comparing it with the one before
// (src/runtime-metadata-sync.ts), so the native process binds the receiver and
// the data role's bundle carries only this lookup.
import { recordOrNull } from "./read-store.ts";

export const RUNTIME_METADATA_SYNC_PATH =
  "/api/v1/internal/runtime-metadata-sync";

export interface RuntimeMetadataReceiver {
  receive(
    request: Request,
    env: unknown,
    deps: { onError?: (error: unknown) => Promise<unknown> },
  ): Promise<Response>;
}

/** The bound receiver's answer, or 503 where this process binds none. */
export async function receiveRuntimeMetadata(
  request: Request,
  env: unknown,
  deps: { onError?: (error: unknown) => Promise<unknown> },
): Promise<Response> {
  const bound = recordOrNull(env)?.RUNTIME_METADATA_RECEIVER;
  if (typeof recordOrNull(bound)?.receive !== "function")
    return Response.json(
      { error: "runtime metadata sync is not provisioned" },
      { status: 503 },
    );
  return (bound as RuntimeMetadataReceiver).receive(request, env, deps);
}
