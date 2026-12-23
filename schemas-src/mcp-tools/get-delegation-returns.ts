import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { DelegationReturnsArtifactSchema } from "../routes/delegation-returns.ts";

export const GetDelegationReturnsInputSchema =
  ROUTE_QUERY_SCHEMAS["/api/v1/chain/delegation-returns"].strict();

export const GetDelegationReturnsOutputSchema = DelegationReturnsArtifactSchema;
