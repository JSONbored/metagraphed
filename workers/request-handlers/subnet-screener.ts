// Kept out of analytics-routes.ts, which metagraphed-data-api bundles for one
// of its composers: the screen and its reads are the API Worker's alone.
import { SOURCES } from "../../src/field-provenance.ts";
import { DEFAULT_CHAIN_NETWORK } from "../../src/chain-network.ts";
import { resolveEmissionPipelineEconomics } from "../../src/emission-pipeline-surface.ts";
import { resolveLiveHealth } from "../../src/health-serving.ts";
import { routeQuery } from "../../src/route-query.ts";
import { SCREEN_CSV_COLUMNS } from "../../src/subnet-screen-limits.ts";
import { screenSubnets } from "../../src/subnet-screen.ts";
import { csvRequested, csvResponse } from "../csv.ts";
import { contractVersion, envelopeResponse } from "../responses.ts";
import { readArtifact, readHealthKv } from "../storage.ts";
import {
  analyticsMeta,
  analyticsQueryError,
  economicsCurrentKvReader,
  edgeCacheScope,
  markDataApiTierFallbackResponse,
  withEdgeCache,
  type EdgeCacheCtx,
} from "./analytics.ts";

// GET /api/v1/chain/subnet-screener: every active subnet's figures under one
// set of filters (src/subnet-screen.ts). An unavailable read answers null
// counts in JSON, for a CSV request too: a header with no rows would say that
// no subnet matched.
export async function handleSubnetScreener(
  request: Request,
  env: Env,
  url: URL,
  ctx: EdgeCacheCtx = {},
): Promise<Response> {
  const cacheRequest =
    request.method === "HEAD"
      ? new Request(request, { method: "GET" })
      : request;
  const artifact = async (path: string) => {
    const read = await readArtifact(env, path);
    return read.ok ? read.data : null;
  };
  return withEdgeCache(
    cacheRequest,
    ctx,
    env,
    edgeCacheScope("subnet-screener", DEFAULT_CHAIN_NETWORK),
    async () => {
      const result = await screenSubnets(
        env,
        {
          economics: () =>
            resolveEmissionPipelineEconomics({
              env,
              readHealthKv: economicsCurrentKvReader(),
              contractVersion: contractVersion(env),
              readArtifact: () => artifact("/metagraph/economics.json"),
            }),
          subnets: () => artifact("/metagraph/subnets.json"),
          health: () => resolveLiveHealth({ readHealthKv, env }),
        },
        routeQuery(url),
      );
      if (result.error) return analyticsQueryError(result.error);
      if (result.available && csvRequested(url, cacheRequest))
        return csvResponse(
          result.data.subnets,
          "subnet-screener",
          "short",
          cacheRequest,
          SCREEN_CSV_COLUMNS,
        );
      const response = await envelopeResponse(
        cacheRequest,
        {
          data: result.data,
          meta: await analyticsMeta(
            env,
            "/metagraph/chain/subnet-screener.json",
            result.data.captured_at,
            SOURCES.state,
            SOURCES.events,
            SOURCES.taoUsd,
            SOURCES.registry,
            SOURCES.economics,
            SOURCES.prober,
          ),
        },
        "short",
      );
      return result.available
        ? response
        : markDataApiTierFallbackResponse(response);
    },
  );
}
