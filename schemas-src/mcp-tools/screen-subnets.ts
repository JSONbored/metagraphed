import { ROUTE_QUERY_SCHEMAS } from "../route-queries.ts";
import { SubnetScreenerArtifactSchema } from "../routes/subnet-screener.ts";

export const ScreenSubnetsInputSchema = ROUTE_QUERY_SCHEMAS[
  "/api/v1/chain/subnet-screener"
]
  .omit({ format: true })
  .strict();

export const ScreenSubnetsOutputSchema = SubnetScreenerArtifactSchema;
