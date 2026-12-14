import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { ChainSubnetChangesArtifactSchema } from "../routes/chain-subnet-changes.ts";

export const GetChainSubnetChangesInputSchema =
  ROUTE_QUERY_SCHEMAS["/api/v1/chain/subnet-changes"].strict();

export const GetChainSubnetChangesOutputSchema =
  ChainSubnetChangesArtifactSchema;
