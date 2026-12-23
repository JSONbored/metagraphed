// The emission recipients route, apart from analytics.ts: data-api bundles that
// module, and has no use for this read's builder or the owner links behind it.
import { SOURCES } from "../../src/field-provenance.ts";
import { DEFAULT_CHAIN_NETWORK } from "../../src/chain-network.ts";
import type { RecipientWindow } from "../../src/emission-recipients-store.ts";
import { emissionRecipients } from "../../src/emission-recipients.ts";
import { routeQuery } from "../../src/route-query.ts";
import {
  edgeCacheScope,
  markDataApiTierFallbackResponse,
  type EdgeCacheCtx,
} from "../edge-cache.ts";
import { envelopeResponse } from "../responses.ts";
import { analyticsMeta, withEdgeCache } from "./analytics.ts";

// GET /api/v1/subnets/{netuid}/emission-recipients: where the subnet's
// emission goes, from the shared read in src/emission-recipients.ts. No store
// or a failed read answers no part at all, marked so it is not cached.
export async function handleSubnetEmissionRecipients(
  request: Request,
  env: Env,
  netuid: number,
  url: URL,
  ctx: EdgeCacheCtx = {},
): Promise<Response> {
  const cacheRequest =
    request.method === "HEAD"
      ? new Request(request, { method: "GET" })
      : request;
  return withEdgeCache(
    cacheRequest,
    ctx,
    env,
    edgeCacheScope("subnet-emission-recipients", DEFAULT_CHAIN_NETWORK),
    async () => {
      const { data, available } = await emissionRecipients(
        env,
        netuid,
        routeQuery(url).window as RecipientWindow | undefined,
      );
      const response = await envelopeResponse(
        cacheRequest,
        {
          data,
          meta: await analyticsMeta(
            env,
            `/metagraph/subnets/${netuid}/emission-recipients.json`,
            data.captured_at,
            SOURCES.state,
            SOURCES.taoUsd,
          ),
        },
        "short",
      );
      return available ? response : markDataApiTierFallbackResponse(response);
    },
  );
}
