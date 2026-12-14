import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { ChainEconomicsArtifactSchema } from "../routes/market-economics.ts";

export const GetChainEconomicsInputSchema =
  ROUTE_QUERY_SCHEMAS["/api/v1/chain/economics"].strict();

export const GetChainEconomicsOutputSchema = ChainEconomicsArtifactSchema;
